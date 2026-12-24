import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const chmodAsync = promisify(chmod);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "services/relay-v2/install.sh");
const BASH_BIN = process.platform === "darwin" ? "/bin/bash" : "bash";

function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function createCurlStub(rootDir, routes) {
  const binDir = path.join(rootDir, "bin");
  const fixturesDir = path.join(rootDir, "fixtures");
  const logFile = path.join(rootDir, "curl-requests.log");
  const routesFile = path.join(rootDir, "routes.tsv");

  await writeFile(logFile, "", "utf8");
  const lines = [];
  let index = 0;
  for (const [key, spec] of Object.entries(routes)) {
    const filePath = path.join(fixturesDir, `resp-${index}`);
    index += 1;
    const delay = spec.delay ?? "0";
    const errText = spec.stderr ?? "";
    const errFile = path.join(fixturesDir, `err-${index}`);
    await writeFile(errFile, errText, "utf8");
    if (spec.ok) {
      await writeFile(filePath, spec.body);
      lines.push(`${key}\t0\t${filePath}\t${delay}\t${errFile}`);
    } else {
      lines.push(`${key}\t${spec.exitCode ?? 22}\t\t${delay}\t${errFile}`);
    }
  }
  await writeFile(routesFile, `${lines.join("\n")}\n`, "utf8");

  const curlPath = path.join(binDir, "curl");
  const stubScript = `#!/usr/bin/env bash
set -euo pipefail
out=""
url=""
range=""
head_only="0"
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o|--output)
      out="$2"
      shift 2
      ;;
    -r|--range)
      range="$2"
      shift 2
      ;;
    -I|--head)
      head_only="1"
      shift
      ;;
    --connect-timeout|--max-time|--proto|--proto-redir|--max-redirs|--retry|--retry-delay|--resolve|-H|--header|-A|--user-agent)
      shift 2
      ;;
    -*)
      if [[ "$1" == *I* ]]; then
        head_only="1"
      fi
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done

mode="GET"
if [[ -n "$range" ]]; then
  mode="RANGE:$range"
elif [[ "$head_only" == "1" ]]; then
  mode="HEAD"
fi

printf '%s\\t%s\\n' "$mode" "$url" >> "${logFile}"

match_route() {
  local want="$1"
  while IFS=$'\\t' read -r route_key route_code route_file route_delay route_err; do
    [[ -z "$route_key" ]] && continue
    if [[ "$route_key" == "$want" ]]; then
      if [[ "$route_delay" != "0" ]]; then
        sleep "$route_delay"
      fi
      if [[ -n "$route_err" && -s "$route_err" ]]; then
        cat "$route_err" >&2
      fi
      if [[ -n "$route_file" && -f "$route_file" ]]; then
        if [[ -n "$out" ]]; then
          if [[ "$out" != "/dev/null" ]]; then
            cp "$route_file" "$out"
          fi
        else
          cat "$route_file"
        fi
      fi
      exit "$route_code"
    fi
  done < "${routesFile}"
}

match_route "\${mode} \${url}"
match_route "\${url}"
printf 'curl: (22) The requested URL returned error: 404\\n' >&2
exit 22
`;
  await writeFile(curlPath, stubScript, "utf8");
  await chmodAsync(curlPath, 0o755);

  return { binDir, logFile };
}

function runSnippet(snippet, { binDir, env = {} }) {
  const result = spawnSync(BASH_BIN, ["-euo", "pipefail", "-c", snippet], {
    env: {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      ...env,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status ?? 1,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

describe.skipIf(process.platform === "win32")("services/relay-v2/install.sh", () => {
  const tempDirs = [];

  async function makeTempWorkspace() {
    const root = await mkdtemp(path.join(os.tmpdir(), "codexhost-install-relay-v2-test-"));
    tempDirs.push(root);
    await mkdir(path.join(root, "bin"), { recursive: true });
    await mkdir(path.join(root, "fixtures"), { recursive: true });
    return root;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes bash syntax check", () => {
    execFileSync(BASH_BIN, ["-n", INSTALL_SCRIPT], { stdio: "pipe" });
  });

  it("prints help cleanly both directly and when piped via stdin", async () => {
    const direct = spawnSync(BASH_BIN, [INSTALL_SCRIPT, "--help"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain("https://app.chost.dev/install.sh");
    expect(direct.stdout).toContain("--domain <hostname>");
    expect(direct.stdout).toContain("--proxy <url-or-host>");
    expect(direct.stdout).toContain("--uninstall");
    expect(direct.stderr).toBe("");

    const scriptContent = await readFile(INSTALL_SCRIPT, "utf8");
    const piped = spawnSync(BASH_BIN, ["-s", "--", "--help"], {
      input: scriptContent,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(piped.status).toBe(0);
    expect(piped.stdout).toContain("CodexHost Relay v2 Linux Installer");
    expect(piped.stderr).toBe("");
  });

  it("parses all 3 modes and rejects invalid or conflicting flags", async () => {
    const root = await makeTempWorkspace();
    const binDir = path.join(root, "bin");

    const bareIp = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args; printf '%s|%s|%s|%s\n' "$MODE" "$PORT" "$LISTEN_ADDR" "$TLS_SELF_SIGNED"`,
      { binDir },
    );
    expect(bareIp.status).toBe(0);
    expect(bareIp.stdout.trim()).toBe("bare-ip|18443|:18443|1");

    const domainMode = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args --domain Relay.Example.COM --acme-email ops@example.com; printf '%s|%s|%s|%s|%s|%s\n' "$MODE" "$DOMAIN" "$PORT" "$LISTEN_ADDR" "$PUBLIC_URL" "$ACME_EMAIL"`,
      { binDir },
    );
    expect(domainMode.status).toBe(0);
    expect(domainMode.stdout.trim()).toBe(
      "domain|relay.example.com|443|:443|https://relay.example.com|ops@example.com",
    );

    const proxyMode = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args --proxy relay.example.com; printf '%s|%s|%s|%s\n' "$MODE" "$PORT" "$LISTEN_ADDR" "$PUBLIC_URL"`,
      { binDir },
    );
    expect(proxyMode.status).toBe(0);
    expect(proxyMode.stdout.trim()).toBe("proxy|8080|127.0.0.1:8080|https://relay.example.com");

    const proxyWithPath = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args --proxy https://relay.example.com/prefix/ --port 9090; printf '%s|%s|%s|%s\n' "$MODE" "$PORT" "$LISTEN_ADDR" "$PUBLIC_URL"`,
      { binDir },
    );
    expect(proxyWithPath.status).toBe(0);
    expect(proxyWithPath.stdout.trim()).toBe(
      "proxy|9090|127.0.0.1:9090|https://relay.example.com/prefix",
    );

    const conflict = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args --domain relay.example.com --proxy relay.example.com`,
      { binDir },
    );
    expect(conflict.status).toBe(1);
    expect(conflict.stderr).toContain("--domain and --proxy cannot be used together");

    const ipAsDomain = runSnippet(`source "${INSTALL_SCRIPT}"; parse_args --domain 198.51.100.10`, {
      binDir,
    });
    expect(ipAsDomain.status).toBe(1);
    expect(ipAsDomain.stderr).toContain("Invalid --domain value");
  });

  it("extracts version and asset sha256 from both minified and pretty-printed manifests without jq or python", async () => {
    const root = await makeTempWorkspace();
    const assetName = "codexhost-relay-v2-linux-amd64";
    const expectedSha = sha256Hex("relay-binary-bytes");
    const otherSha = sha256Hex("other-asset-bytes");

    const minifiedPath = path.join(root, "minified.json");
    const prettyPath = path.join(root, "pretty.json");
    const manifestObj = {
      schemaVersion: 1,
      tagName: "v0.55.1",
      version: "0.55.1",
      assets: [
        { name: "other-asset", size: 10, sha256: otherSha },
        { name: assetName, size: 18, sha256: expectedSha.toUpperCase() },
      ],
    };
    await writeFile(minifiedPath, JSON.stringify(manifestObj), "utf8");
    await writeFile(prettyPath, JSON.stringify(manifestObj, null, 2), "utf8");

    const res = runSnippet(
      `source "${INSTALL_SCRIPT}"
      printf '%s|%s\n' "$(extract_manifest_version "${minifiedPath}")" "$(extract_manifest_asset_sha256 "${minifiedPath}" "${assetName}")"
      printf '%s|%s\n' "$(extract_manifest_version "${prettyPath}")" "$(extract_manifest_asset_sha256 "${prettyPath}" "${assetName}")"`,
      { binDir: path.join(root, "bin") },
    );
    expect(res.status).toBe(0);
    expect(res.stdout.trim().split("\n")).toEqual([
      `0.55.1|${expectedSha}`,
      `0.55.1|${expectedSha}`,
    ]);
  });

  it("races CNB and GitHub manifests silently, picks newer semver, races Range probes, and falls back on download failure", async () => {
    const root = await makeTempWorkspace();
    const assetName = "codexhost-relay-v2-linux-amd64";
    const binaryBody = "fake-relay-v2-binary-payload-v0.56.0";
    const binarySha = sha256Hex(binaryBody);

    const cnbManifest = JSON.stringify({
      schemaVersion: 1,
      tagName: "v0.55.0",
      version: "0.55.0",
      assets: [{ name: assetName, size: 10, sha256: sha256Hex("old") }],
    });
    const ghManifest = JSON.stringify({
      schemaVersion: 1,
      tagName: "v0.56.0",
      version: "0.56.0",
      assets: [{ name: assetName, size: binaryBody.length, sha256: binarySha }],
    });

    const cnbLatestUrl =
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/latest/download/release-manifest.json";
    const ghLatestUrl =
      "https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json";
    const cnbBinUrl = `https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.56.0/${assetName}`;
    const ghBinUrl = `https://github.com/BytePioneer-AI/codex-host/releases/download/v0.56.0/${assetName}`;

    const { binDir, logFile } = await createCurlStub(root, {
      [`GET ${cnbLatestUrl}`]: { ok: true, body: cnbManifest, delay: "0" },
      [`GET ${ghLatestUrl}`]: { ok: true, body: ghManifest, delay: "0.2" },
      // Range probe wins on CNB, but actual full CNB download returns corrupted bytes so it must fall back to GitHub!
      [`RANGE:0-0 ${cnbBinUrl}`]: { ok: true, body: "x", delay: "0" },
      [`RANGE:0-0 ${ghBinUrl}`]: {
        ok: false,
        exitCode: 28,
        delay: "0.3",
        stderr: "curl: (28) SSL connection timeout\n",
      },
      [`GET ${cnbBinUrl}`]: { ok: true, body: "corrupted-bytes" },
      [`GET ${ghBinUrl}`]: { ok: true, body: binaryBody },
    });

    const destBin = path.join(root, "out-bin");
    const res = runSnippet(
      `source "${INSTALL_SCRIPT}"
      WORK_DIR="${root}/work"
      mkdir -p "$WORK_DIR"
      ASSET_NAME="${assetName}"
      resolve_release_metadata
      expected_sha="$(extract_manifest_asset_sha256 "$WORK_DIR/release-manifest.json" "$ASSET_NAME")"
      race_binary_mirrors "$RELEASE_TAG" "$ASSET_NAME"
      download_binary_with_fallback "${destBin}" "$expected_sha"
      printf 'RESULT=%s|%s|%s\n' "$RELEASE_TAG" "$PRIMARY_SOURCE" "$DOWNLOAD_SOURCE"`,
      { binDir },
    );

    expect(res.status).toBe(0);
    // Transient curl timeout errors must never leak to stderr!
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("[1/3] Downloading codexhost-relay-v2 v0.56.0 (CNB)...");
    expect(res.stdout).toContain("falling back to GitHub... ✓");
    expect(res.stdout).toContain("RESULT=v0.56.0|CNB|GitHub");

    const downloaded = await readFile(destBin, "utf8");
    expect(downloaded).toBe(binaryBody);

    // Must never hit CNB /releases/latest/download/<binary> directly
    const requests = await readFile(logFile, "utf8");
    expect(requests).not.toContain(`/releases/latest/download/${assetName}`);
  });

  it("picks R2 (dl.chost.dev) when CNB returns 429 and GitHub is slow/failing", async () => {
    const root = await makeTempWorkspace();
    const assetName = "codexhost-relay-v2-linux-amd64";
    const binaryBody = "fake-relay-v2-r2-payload-v0.57.0";
    const binarySha = sha256Hex(binaryBody);

    const r2Manifest = JSON.stringify({
      schemaVersion: 1,
      tagName: "v0.57.0",
      version: "0.57.0",
      assets: [{ name: assetName, size: binaryBody.length, sha256: binarySha }],
    });

    const r2LatestUrl = "https://dl.chost.dev/relay-v2/latest.json";
    const cnbLatestUrl =
      "https://cnb.cool/BytePioneer-AI/codex-host/-/releases/latest/download/release-manifest.json";
    const ghLatestUrl =
      "https://github.com/BytePioneer-AI/codex-host/releases/latest/download/release-manifest.json";
    const r2BinUrl = `https://dl.chost.dev/relay-v2/v0.57.0/${assetName}`;
    const cnbBinUrl = `https://cnb.cool/BytePioneer-AI/codex-host/-/releases/download/v0.57.0/${assetName}`;
    const ghBinUrl = `https://github.com/BytePioneer-AI/codex-host/releases/download/v0.57.0/${assetName}`;

    const { binDir } = await createCurlStub(root, {
      [`GET ${r2LatestUrl}`]: { ok: true, body: r2Manifest, delay: "0" },
      [`GET ${cnbLatestUrl}`]: {
        ok: false,
        exitCode: 22,
        stderr: "curl: (22) The requested URL returned error: 429\n",
      },
      [`GET ${ghLatestUrl}`]: {
        ok: false,
        exitCode: 28,
        delay: "0.2",
        stderr: "curl: (28) SSL connection timeout\n",
      },
      [`RANGE:0-0 ${r2BinUrl}`]: { ok: true, body: "x", delay: "0" },
      [`RANGE:0-0 ${cnbBinUrl}`]: {
        ok: false,
        exitCode: 22,
        stderr: "curl: (22) The requested URL returned error: 429\n",
      },
      [`RANGE:0-0 ${ghBinUrl}`]: { ok: true, body: "x", delay: "0.4" },
      [`GET ${r2BinUrl}`]: { ok: true, body: binaryBody },
    });

    const destBin = path.join(root, "out-r2-bin");
    const res = runSnippet(
      `source "${INSTALL_SCRIPT}"
      WORK_DIR="${root}/work"
      mkdir -p "$WORK_DIR"
      ASSET_NAME="${assetName}"
      resolve_release_metadata
      expected_sha="$(extract_manifest_asset_sha256 "$WORK_DIR/release-manifest.json" "$ASSET_NAME")"
      race_binary_mirrors "$RELEASE_TAG" "$ASSET_NAME"
      download_binary_with_fallback "${destBin}" "$expected_sha"
      printf 'RESULT=%s|%s|%s\n' "$RELEASE_TAG" "$PRIMARY_SOURCE" "$DOWNLOAD_SOURCE"`,
      { binDir },
    );

    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("[1/3] Downloading codexhost-relay-v2 v0.57.0 (R2)... ✓");
    expect(res.stdout).toContain("RESULT=v0.57.0|R2|R2");
    expect(await readFile(destBin, "utf8")).toBe(binaryBody);
  });

  it("verifies local health across bare-ip, proxy, and fresh domain ACME modes", async () => {
    const root = await makeTempWorkspace();
    const { binDir } = await createCurlStub(root, {
      "GET https://127.0.0.1:18443/v2/info": {
        ok: true,
        body: '{"protocol":2,"version":"0.56.0","features":["e2ee"]}',
      },
      "GET http://127.0.0.1:8080/v2/info": {
        ok: true,
        body: '{"protocol":2,"version":"0.56.0","features":["e2ee"]}',
      },
      "GET https://relay.example.com:443/v2/info": {
        ok: false,
        exitCode: 35,
        stderr: "curl: (35) TLS handshake failed\n",
      },
      "HEAD http://127.0.0.1:80/": {
        ok: true,
        body: "HTTP/1.1 301 Moved Permanently\r\nLocation: https://relay.example.com/\r\n\r\n",
      },
    });

    const fakeBin = path.join(root, "fake-relay");
    await writeFile(fakeBin, "#!/usr/bin/env bash\necho 0.56.0\n", "utf8");
    await chmodAsync(fakeBin, 0o755);

    const res = runSnippet(
      `source "${INSTALL_SCRIPT}"
      BIN_PATH="${fakeBin}"

      MODE="bare-ip"; PORT="18443"
      verify_local_health
      printf 'bare=%s|%s\n' "$HEALTH_OK" "$LIVE_VERSION"

      MODE="proxy"; PORT="8080"
      verify_local_health
      printf 'proxy=%s|%s\n' "$HEALTH_OK" "$LIVE_VERSION"

      MODE="domain"; DOMAIN="relay.example.com"; PORT="443"
      verify_local_health
      printf 'domain=%s|%s|%s\n' "$HEALTH_OK" "$LIVE_VERSION" "$HEALTH_DETAIL"`,
      { binDir },
    );

    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout.trim().split("\n")).toEqual([
      "bare=1|0.56.0",
      "proxy=1|0.56.0",
      "domain=1|0.56.0|ACME HTTPS for relay.example.com; cert issues on first external visit",
    ]);
  });

  it("stops systemd service, removes files and user on --uninstall, and renders minimalist summary without ANSI in non-TTY", async () => {
    const root = await makeTempWorkspace();
    const binDir = path.join(root, "bin");
    const fakeSystemdDir = path.join(root, "run-systemd");
    const fakeServiceFile = path.join(root, "codexhost-relay-v2.service");
    const fakeUpdaterService = path.join(root, "codexhost-relay-v2-updater.service");
    const fakeUpdaterTimer = path.join(root, "codexhost-relay-v2-updater.timer");
    const fakeBinPath = path.join(root, "codexhost-relay-v2");
    const fakeDataDir = path.join(root, "data");
    const callLog = path.join(root, "calls.log");

    await mkdir(fakeSystemdDir, { recursive: true });
    await mkdir(fakeDataDir, { recursive: true });
    await writeFile(fakeServiceFile, "[Unit]\n", "utf8");
    await writeFile(fakeBinPath, "binary", "utf8");
    await writeFile(path.join(fakeDataDir, "state.json"), "{}", "utf8");
    await writeFile(callLog, "", "utf8");

    const systemctlStub = path.join(binDir, "systemctl");
    await writeFile(
      systemctlStub,
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "${callLog}"\n`,
      "utf8",
    );
    await chmodAsync(systemctlStub, 0o755);

    const idStub = path.join(binDir, "id");
    await writeFile(
      idStub,
      `#!/usr/bin/env bash\nif [[ "$*" == *"-u codexhost-relay-v2"* ]]; then echo 999; exit 0; fi\n/usr/bin/id "$@"\n`,
      "utf8",
    );
    await chmodAsync(idStub, 0o755);

    const userdelStub = path.join(binDir, "userdel");
    await writeFile(
      userdelStub,
      `#!/usr/bin/env bash\nprintf 'userdel %s\\n' "$*" >> "${callLog}"\n`,
      "utf8",
    );
    await chmodAsync(userdelStub, 0o755);

    const uninstallRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --uninstall --data-dir "${fakeDataDir}"
      SERVICE_FILE="${fakeServiceFile}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      BIN_PATH="${fakeBinPath}"
      SYSTEMD_DIR="${fakeSystemdDir}"
      init_colors
      uninstall_relay`,
      { binDir },
    );

    expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
    expect(uninstallRes.stdout.trim()).toBe("✓ Uninstalled codexhost-relay-v2");
    expect(uninstallRes.stdout).not.toContain("\x1b[");
    const calls = (await readFile(callLog, "utf8")).trim().split("\n");
    expect(calls).toEqual([
      "systemctl stop codexhost-relay-v2",
      "systemctl disable codexhost-relay-v2",
      "systemctl daemon-reload",
      "userdel codexhost-relay-v2",
    ]);

    const existsCheck = runSnippet(
      `test ! -e "${fakeServiceFile}" && test ! -e "${fakeBinPath}" && test ! -e "${fakeDataDir}"`,
      { binDir },
    );
    expect(existsCheck.status).toBe(0);

    const summaryRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args
      RESOLVED_VERSION="0.57.0"
      LIVE_VERSION="0.57.0"
      HEALTH_OK=1
      init_colors
      print_summary 1 "codexhost://relay?url=https%3A%2F%2F1.2.3.4%3A18443"`,
      { binDir },
    );
    expect(summaryRes.status, summaryRes.stderr).toBe(0);
    expect(summaryRes.stdout).not.toContain("\x1b[");
    expect(summaryRes.stdout).toContain("✓ Relay v2 v0.57.0 is running on :18443");
    expect(summaryRes.stdout).toContain("1. Open inbound TCP port 18443");
    expect(summaryRes.stdout).toContain("2. Paste into CodexHost -> Settings -> Remote Access:");
    expect(summaryRes.stdout).toContain("codexhost://relay?url=https%3A%2F%2F1.2.3.4%3A18443");
    expect(summaryRes.stdout).toContain(
      "Uninstall: curl -fsSL https://dl.chost.dev/install.sh | sudo bash -s -- --uninstall --data-dir /var/lib/codexhost-relay-v2",
    );

    const customDir = "/srv/relay state/v2's";
    const customSummaryRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --data-dir "$CUSTOM_DIR"
      RESOLVED_VERSION="0.57.0"
      LIVE_VERSION="0.57.0"
      HEALTH_OK=1
      init_colors
      print_summary 1 "codexhost://relay?url=https%3A%2F%2F1.2.3.4%3A18443"`,
      { binDir, env: { CUSTOM_DIR: customDir } },
    );
    expect(customSummaryRes.status, customSummaryRes.stderr).toBe(0);
    const uninstallLine = customSummaryRes.stdout
      .split("\n")
      .find((line) => line.includes("Uninstall:"));
    expect(uninstallLine).toBeTruthy();
    const argsPart = uninstallLine.split("sudo bash -s -- ")[1]?.trim();
    expect(argsPart).toBeTruthy();
    const roundTripRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      eval "parse_args ${argsPart}"
      printf '%s|%s\n' "$UNINSTALL" "$DATA_DIR"`,
      { binDir },
    );
    expect(roundTripRes.status, roundTripRes.stderr).toBe(0);
    expect(roundTripRes.stdout.trim()).toBe(`1|${customDir}`);
  });

  it("preserves files when systemctl stop cannot confirm stopped state, while keeping repeated uninstall idempotent", async () => {
    const root = await makeTempWorkspace();
    const binDir = path.join(root, "bin");
    const fakeSystemdDir = path.join(root, "run-systemd");
    const fakeServiceFile = path.join(root, "codexhost-relay-v2.service");
    const fakeUpdaterService = path.join(root, "codexhost-relay-v2-updater.service");
    const fakeUpdaterTimer = path.join(root, "codexhost-relay-v2-updater.timer");
    const fakeBinPath = path.join(root, "codexhost-relay-v2");
    const fakeDataDir = path.join(root, "data");

    await mkdir(fakeSystemdDir, { recursive: true });
    await mkdir(fakeDataDir, { recursive: true });
    await writeFile(fakeServiceFile, "[Unit]\n", "utf8");
    await writeFile(fakeBinPath, "binary", "utf8");
    await writeFile(path.join(fakeDataDir, "state.json"), "{}", "utf8");

    const systemctlStub = path.join(binDir, "systemctl");
    await writeFile(
      systemctlStub,
      `#!/usr/bin/env bash
case "$1" in
  stop)
    if [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "bus-error" ]]; then
      echo "Failed to connect to bus: No such file or directory" >&2
      exit 1
    elif [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "still-active" ]]; then
      echo "Failed to stop codexhost-relay-v2.service: Unit not loaded?" >&2
      exit 1
    elif [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "not-loaded" ]]; then
      echo "Failed to stop codexhost-relay-v2.service: Unit codexhost-relay-v2.service not loaded." >&2
      exit 5
    fi
    ;;
  is-active)
    if [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "bus-error" ]]; then
      echo "Failed to connect to bus: No such file or directory" >&2
      exit 1
    elif [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "still-active" ]]; then
      echo "active"
      exit 0
    elif [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "not-loaded" ]]; then
      echo "inactive"
      exit 3
    fi
    ;;
  disable)
    if [[ "\${FAKE_SYSTEMCTL_MODE:-}" == "not-loaded" ]]; then
      echo "Failed to disable unit: Unit file codexhost-relay-v2.service does not exist." >&2
      exit 1
    fi
    ;;
esac
`,
      "utf8",
    );
    await chmodAsync(systemctlStub, 0o755);

    for (const mode of ["bus-error", "still-active"]) {
      const failRes = runSnippet(
        `source "${INSTALL_SCRIPT}"
        parse_args --uninstall --data-dir "${fakeDataDir}"
        SERVICE_FILE="${fakeServiceFile}"
        UPDATER_SERVICE_FILE="${fakeUpdaterService}"
        UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
        BIN_PATH="${fakeBinPath}"
        SYSTEMD_DIR="${fakeSystemdDir}"
        init_colors
        uninstall_relay`,
        { binDir, env: { FAKE_SYSTEMCTL_MODE: mode } },
      );
      expect(failRes.status).toBe(1);
      expect(failRes.stderr).toContain("Failed to stop codexhost-relay-v2");
      const preservedCheck = runSnippet(
        `test -f "${fakeServiceFile}" && test -f "${fakeBinPath}" && test -f "${fakeDataDir}/state.json"`,
        { binDir },
      );
      expect(preservedCheck.status).toBe(0);
    }

    await rm(fakeServiceFile, { force: true });
    await rm(fakeBinPath, { force: true });
    await rm(fakeDataDir, { recursive: true, force: true });

    const repeatRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --uninstall --data-dir "${fakeDataDir}"
      SERVICE_FILE="${fakeServiceFile}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      BIN_PATH="${fakeBinPath}"
      SYSTEMD_DIR="${fakeSystemdDir}"
      init_colors
      uninstall_relay`,
      { binDir, env: { FAKE_SYSTEMCTL_MODE: "not-loaded" } },
    );
    expect(repeatRes.status, repeatRes.stderr).toBe(0);
    expect(repeatRes.stdout.trim()).toBe("✓ Uninstalled codexhost-relay-v2");
  });

  it("installs daily systemd updater timer by default, honors --no-auto-update, skips containers, and cleans up on uninstall", async () => {
    const root = await makeTempWorkspace();
    const binDir = path.join(root, "bin");
    const fakeSystemdDir = path.join(root, "run-systemd");
    const fakeServiceFile = path.join(root, "codexhost-relay-v2.service");
    const fakeUpdaterService = path.join(root, "codexhost-relay-v2-updater.service");
    const fakeUpdaterTimer = path.join(root, "codexhost-relay-v2-updater.timer");
    const fakeBinPath = path.join(root, "codexhost-relay-v2");
    const fakeBakPath = path.join(root, "codexhost-relay-v2.bak");
    const fakeDataDir = path.join(root, "data");
    const fakeDockerEnv = path.join(root, "dockerenv");
    const callLog = path.join(root, "systemctl.log");

    await mkdir(fakeSystemdDir, { recursive: true });
    await mkdir(fakeDataDir, { recursive: true });
    await writeFile(fakeServiceFile, "[Unit]\n", "utf8");
    await writeFile(
      fakeBinPath,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "self-update" && "\${2:-}" == "--help" ]]; then
  echo "Usage of codexhost-relay-v2 self-update:"
  exit 0
fi
exit 1
`,
      "utf8",
    );
    await chmodAsync(fakeBinPath, 0o755);
    await writeFile(fakeBakPath, "old-binary", "utf8");
    await writeFile(callLog, "", "utf8");

    const systemctlStub = path.join(binDir, "systemctl");
    await writeFile(
      systemctlStub,
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "${callLog}"\n`,
      "utf8",
    );
    await chmodAsync(systemctlStub, 0o755);

    // 1. Default systemd host creates updater service + daily randomized timer
    const enableRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args
      BIN_PATH="${fakeBinPath}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      DOCKERENV_FILE="${root}/nonexistent-dockerenv"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      configure_auto_update_timer
      printf 'ACTIVE=%s|FLAG=%s\n' "$AUTO_UPDATE_ACTIVE" "$AUTO_UPDATE"`,
      { binDir },
    );
    expect(enableRes.status, enableRes.stderr).toBe(0);
    expect(enableRes.stdout.trim()).toBe("ACTIVE=1|FLAG=1");

    const updaterServiceContent = await readFile(fakeUpdaterService, "utf8");
    expect(updaterServiceContent).toContain("Type=oneshot");
    expect(updaterServiceContent).toContain(
      `ExecStart=${fakeBinPath} self-update --service-name codexhost-relay-v2`,
    );

    const updaterTimerContent = await readFile(fakeUpdaterTimer, "utf8");
    expect(updaterTimerContent).toContain("OnCalendar=*-*-* 03:00:00");
    expect(updaterTimerContent).toContain("RandomizedDelaySec=2h");
    expect(updaterTimerContent).toContain("Persistent=true");

    // 2. --no-auto-update disables and removes existing updater timer/service
    const disableRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --no-auto-update
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      DOCKERENV_FILE="${root}/nonexistent-dockerenv"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      configure_auto_update_timer
      printf 'ACTIVE=%s|FLAG=%s\n' "$AUTO_UPDATE_ACTIVE" "$AUTO_UPDATE"`,
      { binDir },
    );
    expect(disableRes.status, disableRes.stderr).toBe(0);
    expect(disableRes.stdout.trim()).toBe("ACTIVE=0|FLAG=0");
    expect(
      runSnippet(`test ! -e "${fakeUpdaterTimer}" && test ! -e "${fakeUpdaterService}"`, { binDir })
        .status,
    ).toBe(0);

    // 3. Container environment (/.dockerenv) skips timer creation completely
    await writeFile(fakeDockerEnv, "", "utf8");
    const containerRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      DOCKERENV_FILE="${fakeDockerEnv}"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      configure_auto_update_timer
      printf 'ACTIVE=%s\n' "$AUTO_UPDATE_ACTIVE"`,
      { binDir },
    );
    expect(containerRes.status, containerRes.stderr).toBe(0);
    expect(containerRes.stdout.trim()).toBe("ACTIVE=0");
    expect(
      runSnippet(`test ! -e "${fakeUpdaterTimer}" && test ! -e "${fakeUpdaterService}"`, { binDir })
        .status,
    ).toBe(0);

    // 4. Legacy binary without self-update skips timer and removes stale updater unit files
    const oldBinPath = path.join(root, "codexhost-relay-v2-old");
    await writeFile(oldBinPath, "#!/usr/bin/env bash\necho 0.50.0\n", "utf8");
    await chmodAsync(oldBinPath, 0o755);
    await writeFile(fakeUpdaterService, "[Unit]\n", "utf8");
    await writeFile(fakeUpdaterTimer, "[Timer]\n", "utf8");
    await writeFile(callLog, "", "utf8");
    const legacyRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args
      BIN_PATH="${oldBinPath}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      DOCKERENV_FILE="${root}/nonexistent-dockerenv"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      configure_auto_update_timer
      printf 'ACTIVE=%s\n' "$AUTO_UPDATE_ACTIVE"`,
      { binDir },
    );
    expect(legacyRes.status, legacyRes.stderr).toBe(0);
    expect(legacyRes.stdout.trim()).toBe("ACTIVE=0");
    expect(legacyRes.stderr).toContain("does not support self-update");
    expect(
      runSnippet(`test ! -e "${fakeUpdaterTimer}" && test ! -e "${fakeUpdaterService}"`, { binDir })
        .status,
    ).toBe(0);

    // 5. --uninstall stops updater timer, updater service, then main service and deletes unit files + .bak + lock
    const fakeLockPath = `${fakeBinPath}.update.lock`;
    await writeFile(fakeUpdaterService, "[Unit]\n", "utf8");
    await writeFile(fakeUpdaterTimer, "[Timer]\n", "utf8");
    await writeFile(fakeLockPath, "", "utf8");
    await writeFile(callLog, "", "utf8");
    const uninstallRes = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --uninstall --data-dir "${fakeDataDir}"
      SERVICE_FILE="${fakeServiceFile}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      BIN_PATH="${fakeBinPath}"
      SYSTEMD_DIR="${fakeSystemdDir}"
      init_colors
      uninstall_relay`,
      { binDir },
    );
    expect(uninstallRes.status, uninstallRes.stderr).toBe(0);
    const calls = (await readFile(callLog, "utf8")).trim().split("\n");
    expect(calls).toEqual([
      "systemctl stop codexhost-relay-v2-updater.timer",
      "systemctl disable codexhost-relay-v2-updater.timer",
      "systemctl stop codexhost-relay-v2-updater.service",
      "systemctl stop codexhost-relay-v2",
      "systemctl disable codexhost-relay-v2",
      "systemctl daemon-reload",
    ]);
    expect(
      runSnippet(
        `test ! -e "${fakeUpdaterTimer}" && test ! -e "${fakeUpdaterService}" && test ! -e "${fakeBakPath}" && test ! -e "${fakeLockPath}"`,
        { binDir },
      ).status,
    ).toBe(0);
  });

  it("preserves existing ExecStart configuration (--domain, --proxy, port, data-dir) in --upgrade mode", async () => {
    const root = await makeTempWorkspace();
    const { binDir } = await createCurlStub(root, {
      "GET https://relay.example.com:8443/v2/info": {
        ok: true,
        body: '{"protocol":2,"version":"0.60.0","features":["e2ee"]}',
      },
      "GET http://127.0.0.1:9090/v2/info": {
        ok: true,
        body: '{"protocol":2,"version":"0.60.0","features":["e2ee"]}',
      },
    });
    const fakeSystemdDir = path.join(root, "run-systemd");
    const fakeServiceFile = path.join(root, "codexhost-relay-v2.service");
    const fakeUpdaterService = path.join(root, "codexhost-relay-v2-updater.service");
    const fakeUpdaterTimer = path.join(root, "codexhost-relay-v2-updater.timer");
    const fakeBinPath = path.join(root, "codexhost-relay-v2");
    const callLog = path.join(root, "systemctl.log");

    await mkdir(fakeSystemdDir, { recursive: true });
    await writeFile(callLog, "", "utf8");
    await writeFile(
      fakeBinPath,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "self-update" && "\${2:-}" == "--help" ]]; then
  echo "Usage of codexhost-relay-v2 self-update:"
  exit 0
fi
exit 1
`,
      "utf8",
    );
    await chmodAsync(fakeBinPath, 0o755);

    const systemctlStub = path.join(binDir, "systemctl");
    await writeFile(
      systemctlStub,
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "${callLog}"\n`,
      "utf8",
    );
    await chmodAsync(systemctlStub, 0o755);

    // Domain mode with custom port and custom data-dir
    const domainUnit = `[Unit]
Description=CodexHost Relay v2

[Service]
ExecStart=${fakeBinPath} --listen :8443 --data-dir "/srv/custom relay" --tls-domain relay.example.com --acme-http-listen :80 --public-url https://relay.example.com:8443
`;
    await writeFile(fakeServiceFile, domainUnit, "utf8");

    const upgradeDomain = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --upgrade
      SERVICE_FILE="${fakeServiceFile}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      BIN_PATH="${fakeBinPath}"
      SYSTEMD_DIR="${fakeSystemdDir}"
      DOCKERENV_FILE="${root}/nonexistent-dockerenv"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      RESOLVED_VERSION="0.60.0"
      init_colors
      upgrade_relay`,
      { binDir },
    );
    expect(upgradeDomain.status, upgradeDomain.stderr).toBe(0);
    expect(upgradeDomain.stdout).toContain("upgraded to v0.60.0 on :8443");
    expect(upgradeDomain.stdout).toContain(`preserved ${fakeServiceFile}`);
    expect(await readFile(fakeServiceFile, "utf8")).toBe(domainUnit);
    const domainCalls = (await readFile(callLog, "utf8")).trim().split("\n");
    expect(domainCalls).toContain("systemctl restart codexhost-relay-v2");
    expect(domainCalls).toContain("systemctl enable --now codexhost-relay-v2-updater.timer");

    // Proxy mode with custom loopback port and data-dir
    const proxyUnit = `[Unit]
Description=CodexHost Relay v2

[Service]
ExecStart=${fakeBinPath} --listen 127.0.0.1:9090 --data-dir /opt/relay-data --public-url https://proxy.example.com
`;
    await writeFile(fakeServiceFile, proxyUnit, "utf8");
    await writeFile(callLog, "", "utf8");

    const upgradeProxy = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --upgrade --no-auto-update
      SERVICE_FILE="${fakeServiceFile}"
      UPDATER_SERVICE_FILE="${fakeUpdaterService}"
      UPDATER_TIMER_FILE="${fakeUpdaterTimer}"
      BIN_PATH="${fakeBinPath}"
      SYSTEMD_DIR="${fakeSystemdDir}"
      DOCKERENV_FILE="${root}/nonexistent-dockerenv"
      CONTAINERENV_FILE="${root}/nonexistent-containerenv"
      CGROUP_FILE="${root}/nonexistent-cgroup"
      container=""
      RESOLVED_VERSION="0.60.0"
      init_colors
      upgrade_relay
      printf 'DATA_DIR=%s|MODE=%s|PORT=%s|PUBLIC_URL=%s\\n' "$DATA_DIR" "$MODE" "$PORT" "$PUBLIC_URL"`,
      { binDir },
    );
    expect(upgradeProxy.status, upgradeProxy.stderr).toBe(0);
    expect(upgradeProxy.stdout).toContain(
      "DATA_DIR=/opt/relay-data|MODE=proxy|PORT=9090|PUBLIC_URL=https://proxy.example.com",
    );
    expect(await readFile(fakeServiceFile, "utf8")).toBe(proxyUnit);
    expect(
      runSnippet(`test ! -e "${fakeUpdaterTimer}" && test ! -e "${fakeUpdaterService}"`, { binDir })
        .status,
    ).toBe(0);

    // Rejects --upgrade combined with fresh-install flags
    const badArgs = runSnippet(
      `source "${INSTALL_SCRIPT}"; parse_args --upgrade --domain relay.example.com`,
      { binDir },
    );
    expect(badArgs.status).toBe(1);
    expect(badArgs.stderr).toContain("--upgrade preserves the existing service configuration");

    // Rejects --upgrade when existing service unit is missing
    await rm(fakeServiceFile, { force: true });
    const missingUnit = runSnippet(
      `source "${INSTALL_SCRIPT}"
      parse_args --upgrade
      SERVICE_FILE="${fakeServiceFile}"
      parse_existing_service_config`,
      { binDir },
    );
    expect(missingUnit.status).toBe(1);
    expect(missingUnit.stderr).toContain("not found");

    // Verifies real main --upgrade fails cleanly when SERVICE_FILE is missing (no bash arithmetic syntax error)
    const unameStub = path.join(binDir, "uname");
    await writeFile(
      unameStub,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "-s" ]]; then echo Linux; exit 0; fi
if [[ "\${1:-}" == "-m" ]]; then echo x86_64; exit 0; fi
exit 0
`,
      "utf8",
    );
    await chmodAsync(unameStub, 0o755);
    const idStub = path.join(binDir, "id");
    await writeFile(
      idStub,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "-u" ]]; then echo 0; exit 0; fi
/usr/bin/id "$@"
`,
      "utf8",
    );
    await chmodAsync(idStub, 0o755);
    const mainMissingUnit = runSnippet(
      `source "${INSTALL_SCRIPT}"
      SERVICE_FILE="${fakeServiceFile}"
      main --upgrade`,
      { binDir },
    );
    expect(mainMissingUnit.status).toBe(1);
    expect(mainMissingUnit.stderr).toContain(`Existing service file ${fakeServiceFile} not found.`);
    expect(mainMissingUnit.stderr).not.toContain("syntax error");

    // Verifies binary_supports_self_update requires exit code 0 from `self-update --help`
    const helpFailBin = path.join(root, "codexhost-relay-v2-help-fail");
    await writeFile(
      helpFailBin,
      `#!/usr/bin/env bash
if [[ "\${1:-}" == "self-update" && "\${2:-}" == "--help" ]]; then
  echo "Usage of codexhost-relay-v2 self-update:" >&2
  exit 1
fi
exit 1
`,
      "utf8",
    );
    await chmodAsync(helpFailBin, 0o755);
    const helpCheck = runSnippet(
      `source "${INSTALL_SCRIPT}"
      if binary_supports_self_update "${fakeBinPath}"; then echo "ok=1"; else echo "ok=0"; fi
      if binary_supports_self_update "${helpFailBin}"; then echo "fail=1"; else echo "fail=0"; fi`,
      { binDir },
    );
    expect(helpCheck.status, helpCheck.stderr).toBe(0);
    expect(helpCheck.stdout.trim().split("\n")).toEqual(["ok=1", "fail=0"]);
  });
});
