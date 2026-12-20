import { studyPreferenceStore } from "./workflows/settings.js";
import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer, OAuthError } from "@modelcontextprotocol/server";
import { MoodleConnection, type MoodleFactory } from "./connect/connection.js";
import { moodleConnectionRouter } from "./connect/router.js";
import type { Config } from "./config.js";
import { getConfig } from "./config.js";
import { MoodleClient } from "./moodle-client.js";
import { registerAllTools } from "./register-tools.js";
import { registerResources } from "./resources/index.js";
import { registerPrompts } from "./prompts/index.js";
import type { HttpConfig } from "./auth/config.js";
import type { SqlAuthStore } from "./auth/sql-store.js";
import { createProvider } from "./auth/provider.js";
import { interactionRouter, type Fetcher } from "./auth/interactions.js";
import { moodleEventHub } from "./events/moodle.js";
import { type WebhookPost, EventError } from "./events/core.js";

export function createAppWithStore(
  config: HttpConfig,
  store: SqlAuthStore,
  dependencies: {
    githubFetch?: Fetcher;
    moodleConfig?: Config;
    moodleFactory?: MoodleFactory;
    createMoodleClient?: () => Promise<MoodleClient>;
    backgroundCleanup?: boolean;
    eventPost?: WebhookPost;
    disableEvents?: boolean;
    disableHttpRateLimits?: boolean;
  } = {},
) {
  const app = express(),
    provider = createProvider(config, store);
  const resource = `${config.publicUrl}/mcp`,
    metadataUrl = `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxyHops);
  app.use(helmet());
  // no-referrer makes native form POSTs send Origin: null. Preserve same-origin
  // browser provenance on interaction pages without leaking referrers off-site.
  // Keep the strict Origin checks and the default no-referrer on OAuth endpoints.
  app.use("/interaction", helmet.referrerPolicy({ policy: "same-origin" }));
  app.get("/healthz", (_req, res) => res.json({ status: "ok" }));
  app.use((req, res, next) => {
    if (req.get("host") !== new URL(config.publicUrl).host) {
      res.status(403).send("Invalid Host");
      return;
    }
    // Preserve the configured issuer even if a proxy forwards untrusted host data.
    req.headers["x-forwarded-host"] = new URL(config.publicUrl).host;
    next();
  });
  if (!dependencies.disableHttpRateLimits) {
    app.use(
      rateLimit({
        windowMs: 60000,
        limit: 240,
        standardHeaders: "draft-8",
        legacyHeaders: false,
      }),
    );
    app.use(
      "/oauth/register",
      rateLimit({
        windowMs: 3600000,
        limit: 20,
        standardHeaders: "draft-8",
        legacyHeaders: false,
      }),
    );
    app.use(
      "/interaction",
      rateLimit({
        windowMs: 60000,
        limit: 30,
        standardHeaders: "draft-8",
        legacyHeaders: false,
      }),
    );
  }
  const metadata = {
    resource,
    authorization_servers: [config.publicUrl],
    scopes_supported: ["moodle:read", "moodle:write"],
    bearer_methods_supported: ["header"],
    resource_name: "Moodle MCP",
  };
  app.get(
    [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ],
    (_req, res) => res.json(metadata),
  );
  app.get("/.well-known/oauth-authorization-server", (req, res) => {
    req.url = "/.well-known/openid-configuration";
    provider.callback()(req, res);
  });
  app.use(interactionRouter(provider, config, store, dependencies.githubFetch));
  const authenticate = requireBearerAuth({
    resourceMetadataUrl: metadataUrl,
    // No scope in the 401 challenge: clients then request every supported scope
    // and the owner picks read-only or read/write on the consent page.
    // Read access is enforced by the verifier below.
    requiredScopes: [],
    verifier: {
      verifyAccessToken: async (token) => {
        const access = await provider.AccessToken.find(token);
        if (
          !access ||
          access.isExpired ||
          access.accountId !== config.ownerId ||
          access.aud !== resource ||
          !access.clientId ||
          !access.grantId ||
          !(await provider.Grant.find(access.grantId))
        )
          throw new OAuthError("invalid_token", "Invalid access token");
        const scopes = (access.scope || "").split(" ");
        if (!scopes.includes("moodle:read"))
          throw new OAuthError("insufficient_scope", "Insufficient scope");
        return {
          token,
          clientId: access.clientId,
          scopes,
          expiresAt: access.exp,
          resource: new URL(resource),
        };
      },
    },
  });
  app.use(
    "/mcp",
    (req, res, next) => {
      const origin = req.get("origin");
      if (origin && origin !== config.publicUrl) {
        res.status(403).send("Origin not allowed");
        return;
      }
      next();
    },
    authenticate,
  );
  const connection = dependencies.moodleConfig
    ? new MoodleConnection(
        store,
        dependencies.moodleConfig,
        dependencies.moodleFactory,
      )
    : undefined;
  if (connection && config.authMode === "password")
    app.use(moodleConnectionRouter(config, store, connection));
  let pending: Promise<MoodleClient> | undefined;
  const getClient = (): Promise<MoodleClient> => {
    if (connection) return connection.getClient();
    if (!pending)
      pending = (
        dependencies.createMoodleClient?.() || MoodleClient.create(getConfig())
      ).catch((error) => {
        pending = undefined;
        throw error;
      });
    return pending;
  };
  const events = moodleEventHub(
    store,
    getClient,
    async (grant) => Boolean(await provider.Grant.find(grant)),
    dependencies.eventPost,
  );
  const eventTimer =
    dependencies.backgroundCleanup === false
      ? undefined
      : setInterval(() => {
          void events
            .tick()
            .catch(() => console.error("MCP event check failed"));
        }, 60000);
  eventTimer?.unref();
  app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
    if (
      !dependencies.disableEvents &&
      typeof req.body?.method === "string" &&
      req.body.method.startsWith("events/")
    ) {
      const access = req.auth
        ? await provider.AccessToken.find(req.auth.token)
        : undefined;
      if (!access?.grantId) {
        res.status(401).end();
        return;
      }
      try {
        if (req.body.method === "events/subscribe") {
          const course = req.body.params?.arguments?.course_id;
          if (typeof course === "string")
            await events.prepare(course, access.grantId);
        }
        const result = await events.hub.handle(
          req.body.method,
          req.body.params ?? {},
          access.grantId,
        );
        res.json({ jsonrpc: "2.0", id: req.body.id ?? null, result });
      } catch (error) {
        const e =
          error instanceof EventError
            ? error
            : new EventError(-32603, "Event operation failed");
        res.json({
          jsonrpc: "2.0",
          id: req.body.id ?? null,
          error: {
            code: e.code,
            message: e.message,
            ...(e.reason ? { data: { reason: e.reason } } : {}),
          },
        });
      }
      return;
    }
    const server = new McpServer({ name: "moodle-mcp", version: "0.11.0" });
    registerAllTools(
      server,
      getClient,
      studyPreferenceStore(store, config.ownerId),
    );
    registerResources(server, getClient);
    registerPrompts(server);
    // Events are handled after the same bearer middleware as tools.
    const capabilities = server.server.getCapabilities();
    server.server.setRequestHandler("server/discover", () => ({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: {
        ...capabilities,
        ...(!dependencies.disableEvents ? { events: {} } : {}),
      },
    }));
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void server.close().catch(() => {});
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => res.status(405).set("Allow", "POST").end());
  app.use(provider.callback());
  const errors: ErrorRequestHandler = (_err, _req, res, _next) => {
    const status =
      typeof _err?.status === "number" && [400, 413].includes(_err.status)
        ? _err.status
        : 500;
    if (status !== 500)
      console.error("Rejected request", _req.method, _req.path, _err?.type);
    const reason: Record<string, string> = {
      "entity.parse.failed": "Malformed request body",
      "entity.too.large": "Request body too large",
      "request.size.invalid": "Request body length mismatch",
      "request.aborted": "Request aborted by client",
      "parameters.too.many": "Too many form parameters",
    };
    if (!res.headersSent)
      res.status(status).json({
        error:
          status === 500
            ? "Request failed; check configuration and upstream availability"
            : (reason[_err?.type] ?? "Invalid or oversized request"),
      });
  };
  app.use(errors);
  const cleanup =
    dependencies.backgroundCleanup === false
      ? undefined
      : setInterval(() => store.cleanup(), 3600000);
  cleanup?.unref();
  return {
    app,
    provider,
    store,
    connection,
    eventsTick: events.tick,
    eventsActive: async () =>
      !dependencies.disableEvents && (await events.active()),
    close: () => {
      if (cleanup) clearInterval(cleanup);
      if (eventTimer) clearInterval(eventTimer);
      store.close();
    },
  };
}
