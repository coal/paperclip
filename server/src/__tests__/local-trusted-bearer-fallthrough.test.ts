import { createHash, createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agentApiKeys, agents, boardApiKeys, heartbeatRuns } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";

// SYN-2877. In local_trusted mode actorMiddleware pre-seeds req.actor with the
// board identity (`local-board`, isInstanceAdmin: true) BEFORE it reads the
// Authorization header. Every failure branch of the Bearer path used to fall
// through on a bare next(), leaving that pre-seed in place — so a Bearer that
// was presented and could NOT be resolved wrote as the human, with a 201 and no
// warning. `authenticated` mode pre-seeds {type:"none"} instead, which is why
// agent-auth-middleware.test.ts sees a 401 on the same inputs and this whole
// class went uncaught.

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

// createLocalAgentJwt cannot mint an already-expired token: jwtConfig() runs
// PAPERCLIP_AGENT_JWT_TTL_SECONDS through parseNumber, which clamps anything
// <= 0 back to the 3600s default. So craft the expired token directly, signed
// with the same per-instance/per-company key the server derives, and differing
// from a live token in exactly one claim: `exp`.
function craftExpiredAgentJwt(input: {
  secret: string;
  agentId: string;
  companyId: string;
  runId: string;
  instanceId: string;
  expiredSecondsAgo: number;
}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const claims = {
    sub: input.agentId,
    company_id: input.companyId,
    adapter_type: "codex_local",
    run_id: input.runId,
    responsible_user_id: "user-claim",
    iat: now - input.expiredSecondsAgo - 3600,
    exp: now - input.expiredSecondsAgo,
    iss: "paperclip",
    aud: "paperclip-api",
    instance_id: input.instanceId,
  };
  const signingInput = `${Buffer.from(JSON.stringify(header), "utf8").toString("base64url")}.${
    Buffer.from(JSON.stringify(claims), "utf8").toString("base64url")
  }`;
  const signingKey = createHmac("sha256", input.secret)
    .update(`jwt:${input.instanceId}:${input.companyId}`)
    .digest("hex");
  const signature = createHmac("sha256", signingKey).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

function createSelectChain(rowsForTable: (table: unknown) => unknown[]) {
  return {
    from(table: unknown) {
      return {
        where() {
          return Promise.resolve(rowsForTable(table));
        },
      };
    },
  };
}

function createDbState(input: {
  agent?: { id: string; companyId: string; status?: string } | null;
  agentKey?: { id: string; agentId: string; companyId: string; keyHash: string; responsibleUserId?: string | null };
  run?: { id: string; companyId: string; agentId: string; responsibleUserId?: string | null };
}) {
  const activity: Array<Record<string, unknown>> = [];
  const agentRow = input.agent
    ? { id: input.agent.id, companyId: input.agent.companyId, status: input.agent.status ?? "active" }
    : null;
  const keyRow = input.agentKey
    ? {
        id: input.agentKey.id,
        agentId: input.agentKey.agentId,
        companyId: input.agentKey.companyId,
        keyHash: input.agentKey.keyHash,
        responsibleUserId: input.agentKey.responsibleUserId ?? null,
        revokedAt: null,
        scopeConfig: null,
      }
    : null;
  const runRow = input.run
    ? {
        id: input.run.id,
        companyId: input.run.companyId,
        agentId: input.run.agentId,
        responsibleUserId: input.run.responsibleUserId ?? null,
      }
    : null;

  const db = {
    select: () =>
      createSelectChain((table) => {
        if (table === boardApiKeys) return [];
        if (table === agentApiKeys) return keyRow ? [keyRow] : [];
        if (table === agents) return agentRow ? [agentRow] : [];
        if (table === heartbeatRuns) return runRow ? [runRow] : [];
        return [];
      }),
    update: () => ({ set: () => ({ where: () => Promise.resolve([]) }) }),
    insert: (table: unknown) => ({
      values(values: Record<string, unknown>) {
        if (table === activityLog) activity.push(values);
        return Promise.resolve([]);
      },
    }),
  } as any;

  return { db, activity };
}

// The live control plane runs local_trusted. That is the mode under test here.
function createLocalTrustedApp(db: any) {
  const app = express();
  app.use(express.json());
  app.use(actorMiddleware(db, { deploymentMode: "local_trusted" }));
  app.get("/actor", (req, res) => {
    res.json(req.actor);
  });
  // Stand-in for any write route: what matters is the identity the write lands as.
  app.post("/comments", (req, res) => {
    res.status(201).json({
      authorAgentId: req.actor.type === "agent" ? req.actor.agentId : null,
      authorUserId: req.actor.type === "board" ? req.actor.userId : null,
      source: req.actor.source,
    });
  });
  app.use(errorHandler);
  return app;
}

describe("SYN-2877: local_trusted must not fall through to board identity", () => {
  const originalSecret = process.env.PAPERCLIP_AGENT_JWT_SECRET;
  const originalTtl = process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS;
  const originalInstanceId = process.env.PAPERCLIP_INSTANCE_ID;

  beforeEach(() => {
    process.env.PAPERCLIP_AGENT_JWT_SECRET = "syn-2877-secret";
    process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS = "3600";
    delete process.env.PAPERCLIP_INSTANCE_ID;
  });

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.PAPERCLIP_AGENT_JWT_SECRET;
    else process.env.PAPERCLIP_AGENT_JWT_SECRET = originalSecret;
    if (originalTtl === undefined) delete process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS;
    else process.env.PAPERCLIP_AGENT_JWT_TTL_SECONDS = originalTtl;
    if (originalInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalInstanceId;
  });

  // --- The behaviour we must PRESERVE: absent auth is still the board. -------

  it("still grants board identity when no Authorization header is present", async () => {
    const { db } = createDbState({ agent: { id: randomUUID(), companyId: randomUUID() } });

    const res = await request(createLocalTrustedApp(db)).get("/actor");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      type: "board",
      userId: "local-board",
      isInstanceAdmin: true,
      source: "local_implicit",
    });
  });

  // --- The defect: a Bearer that was presented but did not resolve. ---------

  it("rejects a run JWT minted by a different control-plane instance (the restart case)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const { db } = createDbState({
      agent: { id: agentId, companyId },
      run: { id: runId, companyId, agentId, responsibleUserId: "user-claim" },
    });

    // Minted by the control-plane instance that has since been restarted away.
    process.env.PAPERCLIP_INSTANCE_ID = "instance-that-died";
    const staleToken = createLocalAgentJwt(agentId, companyId, "codex_local", runId, "user-claim");
    process.env.PAPERCLIP_INSTANCE_ID = "default";

    const res = await request(createLocalTrustedApp(db))
      .post("/comments")
      .set("Authorization", `Bearer ${staleToken}`)
      .send({ body: "written by the agent, not by the human" });

    expect(res.status).toBe(401);
    expect(res.body.authorUserId).not.toBe("local-board");
  });

  it("rejects an EXPIRED run JWT (the dominant case: heartbeat outlives its 1h TTL)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const { db } = createDbState({
      agent: { id: agentId, companyId },
      run: { id: runId, companyId, agentId, responsibleUserId: "user-claim" },
    });

    // verifyLocalAgentJwt returns null for an expired token (`if (exp < now)
    // return null`) exactly as it does for a malformed one — the two are
    // indistinguishable at the call site, which is why both used to land on the
    // board identity.
    const expiredToken = craftExpiredAgentJwt({
      secret: "syn-2877-secret",
      agentId,
      companyId,
      runId,
      instanceId: "default",
      expiredSecondsAgo: 60,
    });

    const app = createLocalTrustedApp(db);

    // Control: the SAME crafted token with `exp` in the future must resolve to
    // the agent. Without this the 401 below could just as well be a bad
    // signature, and the test would pass for the wrong reason.
    const liveToken = craftExpiredAgentJwt({
      secret: "syn-2877-secret",
      agentId,
      companyId,
      runId,
      instanceId: "default",
      expiredSecondsAgo: -3600,
    });
    const control = await request(app).get("/actor").set("Authorization", `Bearer ${liveToken}`);
    expect(control.status, "control token must resolve — otherwise exp is not the isolated variable").toBe(200);
    expect(control.body).toMatchObject({ type: "agent", agentId, source: "agent_jwt" });

    const res = await request(app)
      .post("/comments")
      .set("Authorization", `Bearer ${expiredToken}`)
      .send({ body: "minute 61 of a long heartbeat" });

    expect(res.status).toBe(401);
    expect(res.body.authorUserId).not.toBe("local-board");
  });

  it("rejects a malformed / garbage Bearer", async () => {
    const { db } = createDbState({ agent: { id: randomUUID(), companyId: randomUUID() } });

    const res = await request(createLocalTrustedApp(db))
      .get("/actor")
      .set("Authorization", "Bearer not-a-token-at-all");

    expect(res.status).toBe(401);
  });

  it("rejects an empty Bearer", async () => {
    const { db } = createDbState({ agent: { id: randomUUID(), companyId: randomUUID() } });

    const res = await request(createLocalTrustedApp(db)).get("/actor").set("Authorization", "Bearer   ");

    expect(res.status).toBe(401);
  });

  it("rejects a valid JWT whose agent row no longer exists", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    // agent: null — the row is gone (deleted agent, or wrong company).
    const { db } = createDbState({ agent: null, run: { id: runId, companyId, agentId } });
    const token = createLocalAgentJwt(agentId, companyId, "codex_local", runId, "user-claim");

    const res = await request(createLocalTrustedApp(db))
      .get("/actor")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
  });

  it("rejects a valid JWT for a TERMINATED agent instead of promoting it to instance admin", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const { db } = createDbState({
      agent: { id: agentId, companyId, status: "terminated" },
      run: { id: runId, companyId, agentId },
    });
    const token = createLocalAgentJwt(agentId, companyId, "codex_local", runId, "user-claim");

    const res = await request(createLocalTrustedApp(db))
      .post("/comments")
      .set("Authorization", `Bearer ${token}`)
      .send({ body: "terminated agent write" });

    expect(res.status).toBe(401);
    expect(res.body.authorUserId).not.toBe("local-board");
  });

  it("rejects an agent API key whose agent row is terminated", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const token = "pcp_terminated_agent_key";
    const { db } = createDbState({
      agent: { id: agentId, companyId, status: "terminated" },
      agentKey: { id: randomUUID(), agentId, companyId, keyHash: hashToken(token), responsibleUserId: "user-key" },
    });

    const res = await request(createLocalTrustedApp(db))
      .get("/actor")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
  });

  // --- Belt and braces (ask 2): no Authorization header may ever yield board. -

  it("never resolves a request carrying an Authorization header to local-board", async () => {
    const { db } = createDbState({ agent: { id: randomUUID(), companyId: randomUUID() } });
    const app = createLocalTrustedApp(db);

    // "Bearer" bare is the `Bearer $UNSET_VAR` shape after header trimming.
    for (const value of ["Bearer garbage", "Bearer ", "Bearer", "Bearer a.b.c", "Basic Zm9vOmJhcg=="]) {
      const res = await request(app).get("/actor").set("Authorization", value);
      expect(res.body.userId, `Authorization: ${value}`).not.toBe("local-board");
      expect(res.body.source, `Authorization: ${value}`).not.toBe("local_implicit");
    }
  });
});
