import { redactMultilineSecrets } from "@codexhost/harness-adapter";

const CREDENTIAL_NAME = String.raw`(?:[\w-]*[-_])?(?:api[-_]?key|(?:(?:access|auth|refresh)[-_]?)?token|password|secret|authorization|auth|credentials?)`;
const CREDENTIAL_FLAG = new RegExp(`^--?${CREDENTIAL_NAME}$`, "iu");
const CREDENTIAL_ASSIGNMENT = new RegExp(
  `^((?:\\$env:)?${CREDENTIAL_NAME}|--?${CREDENTIAL_NAME})([:=])`,
  "iu",
);
const POWERSHELL_ENV_ASSIGNMENT = new RegExp(`^\\$env:${CREDENTIAL_NAME}$`, "iu");
const CURL_EXECUTABLE = /(?:^|[/\\])curl(?:\.exe)?$/iu;
const CURL_CREDENTIAL_FLAG = /^(?:-[uU]|--(?:proxy-)?user)$/u;
const CURL_INLINE_CREDENTIAL = /^(?:-[uU](?=.)|--(?:proxy-)?user=)/u;
const URL_SCHEME = /[a-z][a-z\d+.-]*:\/\//iu;
const REDACTED = "[redacted]";

export type ApprovalShell = "Bash" | "PowerShell";

interface ShellWord {
  readonly end: number;
  readonly value: string;
}

function readWord(command: string, start: number, escape: string, boundary: RegExp): ShellWord {
  let end = start;
  let value = "";
  let quote: string | undefined;
  while (end < command.length) {
    const char = command[end]!;
    if (!quote && boundary.test(char)) break;
    const next = command[end + 1];
    if (char === escape && quote !== "'" && next !== undefined) {
      // An escaped newline joins the source lines; the other escaped characters stay in the word.
      if (next !== "\n") value += next;
      end += 2;
      continue;
    }
    if (quote === char) quote = undefined;
    else if (!quote && (char === "'" || char === '"')) quote = char;
    else value += char;
    end += 1;
  }
  return { end, value };
}

function redactWord(raw: string, value: string): string {
  if (!URL_SCHEME.test(value) || raw === value) return redactMultilineSecrets(raw);
  // Inspect the joined URL value so quotes or escapes cannot leave part of a credential behind.
  if (/[\s<>'"`]/u.test(value)) return REDACTED;
  const preview = redactMultilineSecrets(value);
  if (preview === value) return raw;
  if (raw === `'${value}'`) return `'${preview}'`;
  if (raw === `"${value}"`) return `"${preview}"`;
  return REDACTED;
}

/** Redacts recognized credentials in shell words without changing the input sent to the SDK. */
export function redactShellApprovalCommand(command: string, shell: ApprovalShell): string {
  const text = command.replace(/\r\n?/gu, "\n");
  const escape = shell === "Bash" ? "\\" : "`";
  const operator = shell === "Bash" ? /[;&|()\n]/u : /[;&|(){}\n]/u;
  const boundary = shell === "Bash" ? /[\s;&|()<>]/u : /[\s;&|(){}<>]/u;
  let preview = "";
  let credentialValue = false;
  let curl = false;

  for (let start = 0; start < text.length;) {
    const char = text[start]!;
    if (char === escape && text[start + 1] === "\n") {
      preview += text.slice(start, start + 2);
      start += 2;
      continue;
    }
    if (boundary.test(char)) {
      if (operator.test(char)) {
        credentialValue = false;
        curl = false;
      }
      preview += char;
      start += 1;
      continue;
    }
    const { end, value } = readWord(text, start, escape, boundary);
    const raw = text.slice(start, end);
    start = end;

    if (credentialValue) {
      preview += REDACTED;
      credentialValue = /^(?:Bearer|Basic|Token)$/iu.test(value);
      continue;
    }
    // PowerShell allows spaces around the equals sign in an environment assignment.
    if (shell === "PowerShell" && POWERSHELL_ENV_ASSIGNMENT.test(value)) {
      const equals = /^[ \t]*=[ \t]*/u.exec(text.slice(start))?.[0];
      if (equals) {
        preview += raw + equals;
        start += equals.length;
        credentialValue = true;
        continue;
      }
    }
    const assignment =
      CREDENTIAL_ASSIGNMENT.exec(value)?.[0] ??
      (curl ? CURL_INLINE_CREDENTIAL.exec(value)?.[0] : undefined);
    if (assignment) {
      preview += assignment;
      if (value.length > assignment.length) preview += REDACTED;
      else if (shell === "PowerShell") {
        credentialValue =
          assignment.endsWith(":") || POWERSHELL_ENV_ASSIGNMENT.test(assignment.slice(0, -1));
      }
      continue;
    }
    if (
      /^Bearer$/iu.test(value) ||
      CREDENTIAL_FLAG.test(value) ||
      (curl && CURL_CREDENTIAL_FLAG.test(value))
    ) {
      preview += raw;
      credentialValue = true;
      continue;
    }
    curl ||= CURL_EXECUTABLE.test(value);
    preview += redactWord(raw, value);
  }
  return preview;
}
