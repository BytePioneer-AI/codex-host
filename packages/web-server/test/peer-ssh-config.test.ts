import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { readSshConfigHosts } from "../src/peer-ssh-config.ts";

it("parses ~/.ssh/config aliases, expands ~, follows Include globs, filters wildcards, and guards cycles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sshDir = join(root, ".ssh");
  const confDir = join(sshDir, "config.d");
  mkdirSync(confDir, { recursive: true });

  const configPath = join(sshDir, "config");
  const cyclicPath = join(confDir, "cycle.conf");
  const prodPath = join(confDir, "prod.conf");

  writeFileSync(
    prodPath,
    [
      "# Included production hosts",
      "Host gpu-1 gpu-2",
      "  HostName 10.20.30.40",
      "  User mlops",
      "  Port 2222",
      "  IdentityFile ~/.ssh/id_gpu",
      "",
      "Host !excluded *.wildcard host-?",
      "  User nobody",
    ].join("\n"),
    "utf8",
  );

  // Cyclic include back to main config must terminate safely without duplicating entries.
  writeFileSync(
    cyclicPath,
    [
      `Include ${configPath}`,
      "Host staging",
      "  HostName=staging.example.internal",
      '  User="deploy-bot" # inline comment',
      "  Port=2200",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(
    configPath,
    [
      "Include config.d/*.conf",
      "Include 'team configs/hosts.conf' # shared aliases",
      "",
      "Host devbox",
      "  HostName 192.168.1.50",
      "  User alice",
      "  IdentityFile ~/keys/dev_ed25519",
      "",
      "# Duplicate block must keep first-match-wins values",
      "Host devbox",
      "  HostName 192.168.1.99",
      "  Port 2022",
      "",
      "Match host devbox",
      "  User should-not-attach",
      "",
      "Host *",
      "  ServerAliveInterval 60",
    ].join("\n"),
    "utf8",
  );

  mkdirSync(join(sshDir, "team configs"));
  writeFileSync(
    join(sshDir, "team configs", "hosts.conf"),
    [
      "Host 'quoted'",
      "  IdentityFile '~/team keys/id #1' # comment",
      "Host escaped",
      "  IdentityFile ~/team\\ keys/id#2",
      "Host windows",
      '  IdentityFile "C:\\Team Keys\\id_rsa"',
      "Host tabbed\\\tsecond",
      "  Port 2222",
    ].join("\n"),
  );

  const hosts = readSshConfigHosts({ configPath, homeDir: root });
  assert.deepEqual(hosts, [
    {
      alias: "staging",
      hostName: "staging.example.internal",
      user: "deploy-bot",
      port: 2200,
    },
    {
      alias: "gpu-1",
      hostName: "10.20.30.40",
      user: "mlops",
      port: 2222,
      identityFile: join(root, ".ssh", "id_gpu"),
    },
    {
      alias: "gpu-2",
      hostName: "10.20.30.40",
      user: "mlops",
      port: 2222,
      identityFile: join(root, ".ssh", "id_gpu"),
    },
    { alias: "quoted", identityFile: join(root, "team keys", "id #1") },
    { alias: "escaped", identityFile: join(root, "team keys", "id#2") },
    { alias: "windows", identityFile: "C:\\Team Keys\\id_rsa" },
    { alias: "tabbed\\", port: 2222 },
    { alias: "second", port: 2222 },
    {
      alias: "devbox",
      hostName: "192.168.1.50",
      user: "alice",
      port: 2022,
      identityFile: join(root, "keys", "dev_ed25519"),
    },
  ]);

  assert.deepEqual(
    readSshConfigHosts({ configPath: join(root, "does-not-exist"), homeDir: root }),
    [],
  );
});

it("clears active aliases on malformed or empty Host and Match directives", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config");
  const boundaries = [
    'Host ignored "unterminated',
    'Match host "unterminated',
    "Host",
    "Match",
    "Host =",
    "Match # comment",
  ];

  writeFileSync(
    configPath,
    boundaries
      .flatMap((boundary, index) => [
        `Host before-${index}`,
        '  User "unterminated',
        "  Port",
        "  IdentityFile = # comment",
        "  HostName example.test",
        boundary,
        "  User leaked",
        "  Port 2222",
        "  IdentityFile leaked",
      ])
      .join("\n"),
  );

  assert.deepEqual(
    readSshConfigHosts({ configPath, homeDir: root }),
    boundaries.map((_, index) => ({ alias: `before-${index}`, hostName: "example.test" })),
  );
});

it("ignores non-integer or out-of-range Port directives instead of truncating them", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-ssh-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config");

  writeFileSync(
    configPath,
    [
      "Host trailing-chars",
      "  Port 2222abc",
      "Host decimal-port",
      "  Port 22.5",
      "Host zero-port",
      "  Port 0",
      "Host high-port",
      "  Port 70000",
      "Host invalid-then-valid",
      "  Port 2222abc",
      "  Port 2200",
      "Host valid-port",
      "  Port 2222",
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(readSshConfigHosts({ configPath, homeDir: root }), [
    { alias: "trailing-chars" },
    { alias: "decimal-port" },
    { alias: "zero-port" },
    { alias: "high-port" },
    { alias: "invalid-then-valid" },
    { alias: "valid-port", port: 2222 },
  ]);
});
