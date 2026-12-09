/**
 * `deploy --shared` end to end in a fake Cloudflare account (FakeCf, real
 * SQLite D1, the app's Worker built by the SDK's real everyAppWorker()), on
 * a hosted Gateway the CLI installed, whose platform organization the setup
 * claim made: one Worker every organization's members open, with nothing
 * pinning it to one organization. A self-hosted Gateway refuses it, and so
 * does a Cloudflare login that isn't one of the platform organization's
 * owners or admins.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cfD1Database } from "@/lib/cf/d1";
import { applyGateway } from "@/lib/gateway/apply";
import { openRelease, type GatewayRelease } from "@/lib/gateway/release";
import { ensureGatewayResources } from "@/lib/gateway/resources";
import type { DeploymentMode } from "@/lib/gateway/secretsFile";
import { mintSetupLink } from "@/lib/gateway/setup-link";
import type { EveryAppCliManifest } from "@/lib/manifest";
import { createNdjsonSink } from "@/lib/output/events";
import { ACCOUNT_ID, FakeCloudflare } from "@/test/fakeCloudflare";
import { buildGatewayRelease, releaseSource } from "@/test/gatewayRelease";
import { GatewayWorker } from "@/test/gatewayWorker";
import { makeTestHome } from "@/test/home";
import { deployApp } from "./deployApp";

const GATEWAY_URL = "https://example.com";
const TODO: EveryAppCliManifest = { id: "todo", name: "Todos", resources: { d1: ["DB"] } };

let account: FakeCloudflare;
let worker: GatewayWorker;
let tarball: string;
let release: GatewayRelease;
let appDir: string;
let home: string;
let events: Array<Record<string, any>>;

const out = () => createNdjsonSink((line) => events.push(JSON.parse(line)));
const seams = { sleep: async () => undefined, leaseWaitMs: 0 };
const rebind = {
  ...seams,
  openRelease: () => openRelease(tarball),
  source: () => releaseSource(tarball),
};

const gatewayDb = () => account.database("every-app-gateway");
const registry = () =>
  cfD1Database(
    account.cf,
    [...account.databases].find(([, db]) => db.name === "every-app-gateway")![0],
  );
const appRow = (appId: string) =>
  gatewayDb().all(
    "SELECT organization_id, worker_name, scope, status FROM apps WHERE app_slug = ?",
    appId,
  )[0];
const upload = (workerName: string) =>
  account.deploys.findLast((d) => d.workerName === workerName)!;

/**
 * A Gateway this CLI installed at the zone's apex in `mode`, claimed by its
 * owner (on the hosted Gateway, the platform organization's); the
 * Cloudflare login (dev@example.com) is a verified member with `loginRole`.
 */
async function installGateway(
  mode: DeploymentMode,
  { loginRole = "owner" }: { loginRole?: string } = {},
): Promise<{ organizationId: string }> {
  const resources = await ensureGatewayResources(account.cf);
  await applyGateway({
    cf: account.cf,
    out: out(),
    reason: "deploy",
    release,
    accountId: ACCOUNT_ID,
    gatewayHost: "example.com",
    zone: { id: "zone-1", name: "example.com" },
    appBaseDomain: "example.com",
    resources,
    db: cfD1Database(account.cf, resources.d1Id),
    interactive: false,
    cliVersion: "0.3.0",
    deploymentMode: mode,
    ...seams,
  });
  const link = await mintSetupLink({ db: registry(), gatewayUrl: GATEWAY_URL });
  const { organizationId } = worker.claim(link.url, {
    email: loginRole === "owner" ? "dev@example.com" : "owner@example.com",
    name: "Every App",
  });
  if (loginRole !== "owner") {
    gatewayDb().sqlite.exec(`
      INSERT INTO users (id, name, email, email_verified, created_at, updated_at) VALUES ('dev', 'Dev', 'dev@example.com', 1, 0, 0);
      INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ('member-dev', '${organizationId}', 'dev', '${loginRole}', 0);
    `);
  }
  gatewayDb().sqlite.exec("UPDATE users SET email_verified = 1");
  events = [];
  return { organizationId };
}

beforeEach(async () => {
  events = [];
  home = makeTestHome();
  vi.stubEnv("HOME", home);
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
  account = new FakeCloudflare();
  worker = new GatewayWorker(account);
  tarball = await buildGatewayRelease();
  release = await openRelease(tarball);
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), "everyapp-app-"));
  fs.writeFileSync(
    path.join(appDir, "cloudflare.config.ts"),
    "export default defineConfig((ctx) => ({ worker: everyAppWorker({ manifest, entrypoint, ctx }) }));\n",
  );
});

afterEach(async () => {
  await release.cleanup();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(appDir, { recursive: true, force: true });
});

function deploy(options: Partial<Parameters<typeof deployApp>[0]> = {}) {
  account.apps.set(appDir, TODO);
  return deployApp({
    cwd: appDir,
    manifest: TODO,
    out: out(),
    createCf: () => account.cf,
    installDeps: async () => undefined,
    reconcile: rebind,
    live: { fetch: worker.fetch, sleep: async () => undefined },
    ...options,
  });
}

describe("deploy --shared", () => {
  it("uploads one Worker for every organization, owned by the platform organization", async () => {
    const { organizationId } = await installGateway("hosted");

    const result = await deploy({ shared: true });

    expect(result).toMatchObject({ liveUrl: "https://todo.example.com", live: true });
    const workerName = result.workerName;
    expect(appRow("todo")).toMatchObject({
      organization_id: organizationId,
      worker_name: workerName,
      scope: "shared",
      status: "active",
    });
    // Nothing pins it to the owner's organization, and its gateway calls
    // must say which organization they are for.
    const shared = upload(workerName);
    expect(shared.secrets).not.toHaveProperty("EVERY_APP_ORG_ID");
    expect(shared.config["env"]).not.toHaveProperty("EVERY_APP_ORG_ID");
    expect(shared.config["env"]["EVERYAPP_SHARED"]).toEqual({ type: "text", value: "1" });
    expect(events.find((event) => event["step"] === "app.register")).toMatchObject({
      data: { scope: "shared" },
    });

    // A redeploy without --shared keeps it shared.
    await expect(deploy()).resolves.toMatchObject({ live: true });
    expect(appRow("todo")).toMatchObject({ scope: "shared" });
    expect(upload(workerName).config["env"]).not.toHaveProperty("EVERY_APP_ORG_ID");
  });

  it("is refused on a self-hosted Gateway, registering nothing", async () => {
    await installGateway("self_hosted");

    await expect(deploy({ shared: true })).rejects.toMatchObject({
      code: "SHARED_APPS_UNAVAILABLE",
    });
    expect(appRow("todo")).toBeUndefined();
    // Its own apps deploy, pinned to its organization, as ever.
    const result = await deploy();
    expect(appRow("todo")).toMatchObject({ scope: "org" });
    expect(upload(result.workerName).secrets).toHaveProperty("EVERY_APP_ORG_ID");
  });

  it("is refused to a login that isn't a platform owner or admin", async () => {
    await installGateway("hosted", { loginRole: "member" });

    await expect(deploy({ shared: true })).rejects.toMatchObject({
      code: "SHARED_APP_FORBIDDEN",
    });
    expect(appRow("todo")).toBeUndefined();
  });
});
