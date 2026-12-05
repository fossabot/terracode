import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'

// Strip ANSI escape sequences (same pattern as the server's stripAnsi) so
// phrase assertions match what a terminal displays — the fake terraform emits
// recorded colored output and the server returns it verbatim. Built from code
// points so no control character appears in source (lint).
const stripAnsi = (s) =>
  s.replace(new RegExp(`${'\u001b'}(?:\\[[0-9;?]*[ -/]*[\\x40-\\x7e]|\\][^${'\u001b'}\u0007]*(?:\u0007|${'\u001b'}\\\\)|[@-Z\\\\-_])`, 'g'), '')

// Fixture layout (created in beforeAll):
//   base/
//     outside.txt          <- exists OUTSIDE the allowed root
//     root/                <- BASE_DIR
//       hello.txt
//       tokenfile.txt
//       binary.bin
//       big.txt            (> 1 MB)
//       sub/nested.md
//       link-etc -> /etc/hostname        (absolute symlink escape)
//       link-out -> ../outside.txt       (relative symlink escape)
//       link-dir -> ..                   (directory symlink escaping the root)

// Fake terraform binary so the /api/tf/run tests never depend on a real
// installation. All commands emit text-mode output, exactly like a shell —
// including ANSI color: the fixtures below are recorded from a real
// `terraform` 1.4.0 run (green additions, red removals/errors, yellow
// in-place updates, bold headers, dim separators), so the server's parsing
// and the UI's rendering are exercised against authentic styling. fmt strips
// trailing whitespace from .tf files (and prints the changed ones), validate
// greps for an INVALID marker, plan sleeps briefly and sleeps much longer when
// a .slow-plan marker file is present. Lifecycle commands: init/output/state/
// apply are static fixtures; mutating invocations are recorded in .init-log /
// .apply-log (args verbatim) so tests can assert the fixed server-side
// arguments. plan prints per-resource header lines (skipped when a
// .plan-nochanges marker exists), and -out=<file> touches that file like a
// real saved execution plan. A .plan-split-ansi marker makes plan emit an SGR
// sequence split across two writes (with a pause between) so the stream is
// provably chunked inside an escape sequence.
const FAKE_TERRAFORM_SCRIPT = `#!/bin/bash
# Record any injected cloud-credential env vars (empty file when none).
env | grep -E '^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_REGION|ARM_CLIENT_ID|ARM_CLIENT_SECRET|ARM_TENANT_ID|ARM_SUBSCRIPTION_ID|AZURE_CLIENT_ID|AZURE_CLIENT_SECRET|AZURE_TENANT_ID|AZURE_SUBSCRIPTION_ID|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_PROJECT)=' > "\${PWD}/.cred-env" 2>/dev/null || true
# Snapshot the GCP key file content (it persists in the store dir, but a copy
# here makes assertions independent of later logins).
if [ -n "$GOOGLE_APPLICATION_CREDENTIALS" ] && [ -f "$GOOGLE_APPLICATION_CREDENTIALS" ]; then
  cat "$GOOGLE_APPLICATION_CREDENTIALS" > "\${PWD}/.gcp-key-snapshot"
fi
# ANSI styling, recorded from real terraform text-mode output.
ESC=$(printf '\\033')
R="\${ESC}[31m"   # red: removals, errors
G="\${ESC}[32m"   # green: additions, success
Y="\${ESC}[33m"   # yellow: in-place updates
B="\${ESC}[1m"    # bold: headers, "Plan:"
D="\${ESC}[90m"   # bright black (dim): separators, hidden-element notes
Z="\${ESC}[0m"    # reset
Q='"'             # a double-quote char for fixture lines that embed quotes
case "$1" in
  fmt)
    find . -name '*.tf' -not -path './.git/*' -type f | while IFS= read -r f; do
      if grep -qE '[[:space:]]+$' "$f"; then
        sed -i 's/[[:space:]]*$//' "$f"
        echo "\${f#./}"
      fi
    done
    exit 0
    ;;
  validate)
    if grep -rq 'INVALID' --include='*.tf' .; then
      # Recorded error box: red border, bold red "Error:" + title.
      printf '%s\\n' "\${R}╷\${Z}\${Z}" "\${R}│\${Z} \${Z}\${B}\${R}Error: \${Z}\${Z}\${B}Invalid reference\${Z}" "\${R}│\${Z} \${Z}" "\${R}│\${Z} \${Z}\${Z}with bad.x,\${Z}" "\${R}╵\${Z}\${Z}"
      exit 1
    fi
    printf '%s\\n' "\${G}\${B}Success!\${Z} The configuration is valid." "\${Z}"
    exit 0
    ;;
  init)
    printf '%s\\n' "$*" > .init-log
    printf '%s\\n' "\${Z}\${B}\${G}Terraform has been successfully initialized!\${Z}"
    exit 0
    ;;
  output)
    printf '%s\\n' "$*" > .output-args
    # Honor -json so a server-side regression to JSON mode fails the text assertions.
    if [ "$2" = '-json' ]; then
      printf '%s\\n' '{"env":{"value":"prod","type":"string","sensitive":false},"secret_key":{"value":"hidden-value","type":"string","sensitive":true}}'
      exit 0
    fi
    echo 'env = "prod"'
    echo 'secret_key = (sensitive value)'
    exit 0
    ;;
  state)
    case "$2" in
      list)
        echo 'aws_instance.web'
        echo 'module.vpc.aws_subnet.private[0]'
        exit 0
        ;;
      show)
        # Args are state show <address> (no -no-color anymore).
        printf '%s\\n' "Resource address: \${3:-}"
        exit 0
        ;;
      mv)
        printf '%s\\n' "$*" > .state-mv-log
        echo 'Moved 1 object(s).'
        exit 0
        ;;
      rm)
        printf '%s\\n' "$*" > .state-rm-log
        echo 'Removed 1 resource(s).'
        exit 0
        ;;
    esac
    exit 1
    ;;
  plan)
    # A FIFO lets tests edit the configuration while a plan is in progress.
    if [ -p .plan-gate ]; then
      cat main.tf > .plan-observed
      : > .plan-ready
      read -r _ < .plan-gate
    fi
    if [ -f .slow-plan ]; then sleep 4; fi
    printf '%s\n' "$*" > .plan-args
    destroy=0
    detailed=0
    for a in "$@"; do
      case "$a" in
        -destroy) destroy=1 ;;
        -detailed-exitcode) detailed=1 ;;
        -out=*) touch "\${a#-out=}" ;;
      esac
    done
    # Split-sequence fixture: emit an SGR reset across two writes (with a pause)
    # so the stream is provably chunked inside an escape sequence. The first
    # write ends with ESC[0 — no final 'm' yet; it arrives in the second write.
    if [ -f .plan-split-ansi ]; then
      printf '%s' "\${B}  # aws_instance.web\${ESC}[0"
      sleep 0.2
      printf '%s\\n' "m will be created"
      # Also split a multi-byte UTF-8 character (─ = E2 94 80) across two
      # writes so the streaming decoder must carry partial sequences over.
      printf '\\342\\224'
      sleep 0.1
      printf '\\200\n'
      printf '%s\\n' "\${B}Plan:\${Z} 1 to add, 0 to change, 0 to destroy."
      exit 0
    fi
    sleep 0.5
    echo 'Terraform used the selected providers to generate the following execution plan.'
    changes=0
    if [ "$destroy" = "1" ]; then
      printf '%s\\n' "\${B}Plan:\${Z} 0 to add, 0 to change, 1 to destroy."
    elif [ -f .plan-nochanges ]; then
      echo 'No changes. Your infrastructure matches the configuration.'
    elif [ -f .plan-spaces ]; then
      changes=1
      printf '%s\\n' \
        "\${B}  # aws_instance.one\${Z} will be created" \
        "\${B}  # aws_instance.many[\${Q}blue team\${Q}]\${Z} will be created" \
        "\${B}Plan:\${Z} 2 to add, 0 to change, 0 to destroy."
    else
      changes=1
      printf '%s\\n' \
        "Terraform will perform the following actions:" \
        "" \
        "\${B}  # aws_instance.web\${Z} will be created" \
        "\${Z}  \${G}+\${Z}\${Z} resource \${Q}aws_instance\${Q} \${Q}web\${Q} {" \
        "      \${G}+\${Z}\${Z} ami           = (known after apply)" \
        "    }" \
        "" \
        "\${B}  # aws_s3_bucket.logs\${Z} will be updated in-place" \
        "\${Z}  \${Y}~\${Z}\${Z} resource \${Q}aws_s3_bucket\${Q} \${Q}logs\${Q} {" \
        "      \${Y}~\${Z}\${Z} tags = { " \
        "          \${Y}~\${Z}\${Z} \${Q}env\${Q} = \${Q}dev\${Q} \${Y}->\${Z}\${Z} \${Q}prod\${Q}" \
        "        }" \
        "    }" \
        "" \
        "\${B}  # aws_iam_role.old\${Z} must be \${B}\${R}replaced\${Z}" \
        "\${Z}\${R}-\${Z}/\${G}+\${Z}\${Z} resource \${Q}aws_iam_role\${Q} \${Q}old\${Q} {" \
        "    }" \
        "" \
        "\${B}Plan:\${Z} 2 to add, 1 to change, 1 to destroy." \
        "\${Z}\${D}" \
        "$(printf '─%.0s' {1..48})\${Z}"
    fi
    if [ "$detailed" = "1" ] && [ "$changes" = "1" ]; then exit 2; fi
    exit 0
    ;;
  apply)
    if [ ! -f tf.plan ]; then
      echo 'Error: Plan file "tf.plan" not found.' >&2
      exit 1
    fi
    printf '%s\\n' "$*" > .apply-log
    echo 'Apply complete! Resources: 1 added, 0 changed, 0 destroyed.'
    exit 0
    ;;
  version)
    printf '%s\\n' "$*" > .version-args
    # Honor -json so a server-side regression to JSON mode fails the text assertions.
    if [ "$2" = '-json' ]; then
      echo '{"terraform_version":"1.9.8","platform":"linux_amd64"}'
      exit 0
    fi
    echo 'Terraform v1.9.8'
    echo 'on linux_amd64'
    exit 0
    ;;
  workspace)
    case "$2" in
      list)
        printf '%s\\n' '* default' 'staging' 'prod'
        exit 0
        ;;
      new|select)
        printf '%s\\n' "$*" > .ws-log
        echo 'Workspace switched.'
        exit 0
        ;;
    esac
    exit 1
    ;;
  graph)
    cat <<'DOT'
digraph {
	compound = "true"
	newrank = "true"
	subgraph "root" {
		"[root]" label="configuration root" penwidth="2" style="bold"
		"aws_instance.web" label="aws_instance.web" shape="box"
		"aws_s3_bucket.logs" label="aws_s3_bucket.logs" shape="box"
	}
	"provider[\\"registry.terraform.io/hashicorp/aws\\"]" label="provider[\\"registry.terraform.io/hashicorp/aws\\"]" shape="ellipse" style="rounded"
	"[root]" -> "aws_instance.web"
	"[root]" -> "aws_s3_bucket.logs"
	"aws_instance.web" -> "provider[\\"registry.terraform.io/hashicorp/aws\\"]"
	"aws_s3_bucket.logs" -> "provider[\\"registry.terraform.io/hashicorp/aws\\"]"
}
DOT
    exit 0
    ;;
  show)
    if [ "$2" = '-json' ]; then
      [ -f "$3" ] || exit 1
      # A FIFO lets tests hold the JSON rendering in flight (shared busy lock).
      if [ -p .plan-gate ]; then
        : > .plan-ready
        read -r _ < .plan-gate
      fi
      echo '{"format_version":"1.0","planned_values":{"outputs":{"secret":{"sensitive":true,"value":"dummy-plan-secret"}}}}'
      exit 0
    fi
    if [ ! -f tf.plan ]; then
      echo 'Error: Plan file "tf.plan" not found.' >&2
      exit 1
    fi
    printf '%s\\n' "$*" > .show-log
    printf '%s\\n' \
      "Terraform will perform the following actions:" \
      "" \
      "\${B}  # aws_instance.web\${Z} will be created" \
      "\${Z}  \${G}+\${Z}\${Z} resource \${Q}aws_instance\${Q} \${Q}web\${Q} {" \
      "    }" \
      "" \
      "\${B}Plan:\${Z} 1 to add, 0 to change, 0 to destroy."
    exit 0
    ;;
  import)
    printf '%s\\n' "$*" > .import-log
    echo 'Import successful!'
    exit 0
    ;;
  console)
    cat > .console-stdin
    echo '2'
    exit 0
    ;;
esac
exit 2
`

// Fake cloud CLIs so /api/cloud/login tests never touch real accounts. Each
// appends its args + relevant env to $FAKE_CLI_LOG_DIR/<name>.log and mimics
// just enough of the real command for the server's invocations.
const FAKE_AWS_SCRIPT = `#!/bin/bash
LOG="\${FAKE_CLI_LOG_DIR:-/tmp}/aws.log"
{ echo "args: $*"; env | grep -E '^AWS_' ; } >> "$LOG" 2>/dev/null || true
if [ "\${1:-}" = "sts" ] && [ "\${2:-}" = "get-caller-identity" ]; then
  if [ "$AWS_ACCESS_KEY_ID" = "AKIABADKEY0000" ]; then
    echo 'An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation: The security token included in the request is invalid.' >&2
    exit 1
  fi
  printf '%s\\n' '{"UserId":"AIDAEXAMPLE","Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/test"}'
  exit 0
fi
exit 1
`

const FAKE_AZ_SCRIPT = `#!/bin/bash
LOG="\${FAKE_CLI_LOG_DIR:-/tmp}/az.log"
echo "args: $*" >> "$LOG" 2>/dev/null || true
# az passes the service principal as explicit flags (no env-var support).
pw=""
for a in "$@"; do case "$a" in --password=*) pw="\${a#--password=}";; esac; done
case "\${1:-}" in
  login)
    if [ "$pw" = "bad-secret-123456" ]; then
      echo '[{"error":"AADSTS7000215: Invalid client secret provided."}]' >&2
      exit 1
    fi
    printf '%s\\n' '[{"id":"sub-fake","name":"fake-subscription","user":{"name":"sp@test"}}]'
    ;;
  account)
    case "\${2:-}" in
      set) printf '%s\\n' '{"id":"'"\${3#--subscription=}"'","name":"fake-subscription"}' ;;
      show) printf '%s\\n' '{"id":"sub-fake","name":"fake-subscription","user":{"name":"sp@test"}}' ;;
    esac
    ;;
esac
exit 0
`

const FAKE_GCLOUD_SCRIPT = `#!/bin/bash
LOG="\${FAKE_CLI_LOG_DIR:-/tmp}/gcloud.log"
echo "args: $*" >> "$LOG" 2>/dev/null || true
case "\${1:-} \${2:-}" in
  "auth activate-service-account")
    kf=""
    for a in "$@"; do case "$a" in --key-file=*) kf="\${a#--key-file=}";; esac; done
    if [ -z "$kf" ] || [ ! -f "$kf" ]; then
      echo 'ERROR: (gcloud.auth.activate-service-account) The file does not exist.' >&2
      exit 1
    fi
    email=$(grep -o '"client_email"[[:space:]]*:[[:space:]]*"[^"]*"' "$kf" | head -1 | cut -d'"' -f4)
    printf '%s\\n' "\${email:-unknown}" > "\${FAKE_CLI_LOG_DIR}/gcloud-account" 2>/dev/null || true
    echo "Activated service account credentials for: [\${email:-unknown}]"
    exit 0
    ;;
  "config set")
    exit 0
    ;;
  "config get-value")
    if [ "\${3:-}" = "account" ]; then cat "\${FAKE_CLI_LOG_DIR}/gcloud-account" 2>/dev/null; fi
    exit 0
    ;;
esac
exit 1
`

// Fake git binary so the /api/git/* tests never depend on a real repository.
// A directory is "a repo" when it contains a .git/ dir, EXCEPT `init`, which
// works on non-repos and creates .git. Fixtures live inside .git:
//   .git/current-branch    name for `rev-parse --abbrev-ref HEAD` (default "HEAD")
//   .git/branches-list     one branch per line (`for-each-ref refs/heads`)
//   .git/remotes-fixture   raw `remote -v` output ("<name>\t<url> (fetch|push)")
//   .git/status-fixture    raw bytes emitted by `status --porcelain=v1 -z`
//   .git/toplevel          optional override for `rev-parse --show-toplevel`
//   .git/revparse-fail     when present, `rev-parse --show-toplevel` exits 128
//   .git/revparse-slow     when present, `rev-parse --show-toplevel` sleeps first
//   .git/op-gate-<op>      FIFO: hold mutating op <op> in flight (see below)
//   .git/heads/<path>      content returned by `show HEAD:<path>`
//   .git/add-log           one line per `add` invocation (args verbatim)
//   .git/staged            marker: staged changes exist (created by add, cleared
//                          by commit); its presence makes `diff --cached --quiet`
//                          exit 1 like real git
//   .git/noop-add          when present, `add` stages nothing (clean tree)
//   .git/op-log            one line per mutating op (branch/checkout/merge/rebase/
//                          push/pull/fetch/init/remote add), args verbatim
//   .git/env-log           auth-related env vars recorded on each push/pull/fetch
//   .git/origin-url        url recorded by `remote add origin <url>`
//   .git/init-meta         "branch=<name>" when init was given -b <name>
//   .git/merge-conflict    when present, merge exits 1 with conflict output
//   .git/rebase-conflict   when present, rebase exits 1 with conflict output
//   .git/push-fail         when present, push exits 128 (auth failure)
const FAKE_GIT_SCRIPT = `#!/bin/bash
if [ "$1" = "init" ]; then
  mkdir -p .git
  shift
  printf '%s\\n' "init $*" >> .git/op-log
  while [ $# -gt 0 ]; do
    case "$1" in
      -b) echo "branch=$2" >> .git/init-meta; shift 2 ;;
      *) shift ;;
    esac
  done
  exit 0
fi

if [ ! -d .git ]; then
  echo 'fatal: not a git repository (or any of the parent directories): .git' >&2
  exit 128
fi

# A FIFO named op-gate-<op> lets tests hold that operation in flight while
# asserting on the shared busy lock. The marker appears once the process is
# blocked, which happens only after the server handler took the lock; the op-log
# entry below is written only after the gate releases.
if [ -p ".git/op-gate-$1" ]; then
  : > .git/op-ready
  read -r _ < ".git/op-gate-$1"
fi

# Record the auth-related env vars the server injected for network ops.
log_env() {
  {
    printf 'GIT_ASKPASS=%s\\n' "\${GIT_ASKPASS:-}"
    printf 'TC_GH_HOST=%s\\n' "\${TC_GH_HOST:-}"
    printf 'TC_GH_USER=%s\\n' "\${TC_GH_USER:-}"
    printf 'TC_GH_TOKEN=%s\\n' "\${TC_GH_TOKEN:-}"
    printf 'TC_GL_HOST=%s\\n' "\${TC_GL_HOST:-}"
    printf 'GIT_TERMINAL_PROMPT=%s\\n' "\${GIT_TERMINAL_PROMPT:-}"
  } >> .git/env-log
}

case "$1" in
  status)
    cat .git/status-fixture 2>/dev/null || true
    ;;
  rev-parse)
    case "$2" in
      --show-toplevel)
        # Markers let tests simulate a failed or slow root lookup.
        if [ -f .git/revparse-fail ]; then echo 'fatal: could not determine the repository root' >&2; exit 128; fi
        if [ -f .git/revparse-slow ]; then sleep 3; fi
        if [ -f .git/toplevel ]; then cat .git/toplevel; else printf '%s\\n' "$PWD"; fi
        ;;
      --abbrev-ref)
        if [ -f .git/current-branch ]; then cat .git/current-branch; else echo 'HEAD'; fi
        ;;
      --is-inside-work-tree)
        echo true
        ;;
      --short) echo abc1234 ;;
    esac
    ;;
  for-each-ref)
    cat .git/branches-list 2>/dev/null || true
    ;;
  remote)
    case "$2" in
      -v)
        cat .git/remotes-fixture 2>/dev/null || true
        exit 0
        ;;
      add)
        printf '%s\\n' "$*" >> .git/op-log
        echo "$4" > .git/origin-url
        ;;
    esac
    ;;
  branch)
    printf '%s\\n' "$*" >> .git/op-log
    exit 0
    ;;
  checkout)
    printf '%s\\n' "$*" >> .git/op-log
    if [ -f .git/checkout-fail ]; then echo 'error: pathspec did not match any file(s)' >&2; exit 1; fi
    if [ "$2" = "-b" ]; then echo "\${3:-}" > .git/current-branch; else echo "\${2:-}" > .git/current-branch; fi
    exit 0
    ;;
  merge)
    printf '%s\\n' "$*" >> .git/op-log
    if [ -f .git/merge-conflict ]; then
      echo 'Auto-merging file.txt' >&2
      echo 'CONFLICT (content): Merge conflict in file.txt' >&2
      exit 1
    fi
    echo 'Merge made by the "ort" strategy.'
    exit 0
    ;;
  rebase)
    printf '%s\\n' "$*" >> .git/op-log
    case "$2" in
      --abort|--continue|--skip) exit 0 ;;
      *)
        if [ -f .git/rebase-conflict ]; then
          echo 'error: could not apply abc1234... commit msg' >&2
          echo 'CONFLICT (content): Merge conflict in file.txt' >&2
          exit 1
        fi
        echo 'Successfully rebased and updated refs/heads/main.'
        exit 0
        ;;
    esac
    ;;
  push)
    printf '%s\\n' "$*" >> .git/op-log
    log_env
    if [ -f .git/askpass-prompt ]; then
      "$GIT_ASKPASS" "$(cat .git/askpass-prompt)" > .git/askpass-result 2>/dev/null
      printf '%s\\n' "$?" > .git/askpass-code
    fi
    if [ -f .git/push-fail ]; then
      echo 'fatal: could not read Username for https://github.com: terminal prompts disabled' >&2
      exit 128
    fi
    echo 'To github.com:owner/repo.git'
    echo ' * [new branch] main -> main'
    exit 0
    ;;
  pull)
    printf '%s\\n' "$*" >> .git/op-log
    log_env
    if [ -f .git/pull-conflict ]; then
      echo 'Auto-merging file.txt' >&2
      echo 'CONFLICT (content): Merge conflict in file.txt' >&2
      exit 1
    fi
    echo 'Already up to date.'
    exit 0
    ;;
  fetch)
    printf '%s\\n' "$*" >> .git/op-log
    log_env
    echo 'From github.com:owner/repo'
    exit 0
    ;;
  log)
    # Metadata mode has a trailing <hash> arg (5 args); list mode has exactly 4.
    if [ $# -ge 5 ]; then
      if [ -f .git/commit-missing ]; then
        echo "fatal: bad revision 'xyz123'" >&2
        exit 128
      fi
      cat .git/commit-meta 2>/dev/null || true
      exit 0
    fi
    cat .git/log-fixture 2>/dev/null || true
    exit 0
    ;;
  show)
    # git show --name-status --format= <hash> -> changed-files list (no header).
    if [ "$2" = "--name-status" ]; then
      cat .git/name-status 2>/dev/null || true
      exit 0
    fi
    case "$2" in
      HEAD:*)
        f=".git/heads/\${2#HEAD:}"
        if [ -f "$f" ]; then cat "$f"; exit 0; fi
        echo "fatal: path '\${2#HEAD:}' does not exist in 'HEAD'" >&2
        exit 1
        ;;
      *)
        # git show <hash>:<path> or <hash>^:<path> -> commit blob fetch.
        key="$(printf '%s' "$2" | tr / _)"
        b=".git/blobs/$key"
        if [ -f "$b" ]; then cat "$b"; exit 0; fi
        echo "fatal: path '$2' does not exist in commit" >&2
        exit 1
        ;;
    esac
    ;;
  add)
    printf '%s\\n' "$*" >> .git/add-log
    if [ ! -f .git/noop-add ]; then touch .git/staged; fi
    ;;
  diff)
    if [ -f .git/staged ]; then exit 1; fi
    exit 0
    ;;
  commit)
    printf '%s\\n' "$3" > .git/last-commit-msg
    rm -f .git/staged
    echo "[master abc1234] $3"
    ;;
esac
exit 0
`

let base = ''
let root = ''
let app = null
let serverModule = null
let startFileWatcher = null
let stopFileWatcher = null
let registryServer = null
// Fake infracost binary so /api/tf/cost never downloads price data or needs an
// API key: records its args, emits a fixed breakdown JSON, and fails when a
// .infracost-fail marker file exists in the working directory.
const FAKE_INFRACOST_SCRIPT = `#!/bin/bash
echo "$*" > .infracost-args
if [ -f .infracost-fail ]; then
  echo 'Error: something went wrong in the fake infracost' >&2
  exit 1
fi
cat <<'JSON'
{
  "version": "0.15.0",
  "currency_symbol": "$",
  "total_monthly_cost": "37.46",
  "projects": [
    {
      "id": "proj-1",
      "path": ".",
      "name": "root module",
      "monthly_cost": "37.46",
      "resources": [
        {"address": "aws_instance.web", "monthly_cost": "29.50"},
        {"address": "aws_s3_bucket.logs", "monthly_cost": "7.96"}
      ]
    }
  ],
  "errors": [],
  "warnings": []
}
JSON
exit 0`

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'terracode-api-'))
  root = path.join(base, 'root')
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(base, 'outside.txt'), 'OUTSIDE SECRET\n')
  fs.writeFileSync(path.join(root, 'hello.txt'), 'hello world\n')
  fs.writeFileSync(path.join(root, 'tokenfile.txt'), 'prefix line\nzebra42 unique token\nsuffix\n')
  fs.writeFileSync(path.join(root, 'sub', 'nested.md'), '# nested\n')
  fs.writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
  fs.writeFileSync(path.join(root, 'big.txt'), 'a\n'.repeat(600_000)) // ~1.2 MB
  fs.symlinkSync('/etc/hostname', path.join(root, 'link-etc'))
  fs.symlinkSync('../outside.txt', path.join(root, 'link-out'))
  fs.symlinkSync('..', path.join(root, 'link-dir'))

  // Terraform fixture directories (populated by the /api/tf/run tests).
  for (const name of ['fmt', 'valid', 'invalid', 'plan', 'slow']) {
    fs.mkdirSync(path.join(root, 'tf', name), { recursive: true })
  }

  // Multi-root fixture: a second "repository" outside BASE_DIR.
  const extra = path.join(base, 'extra')
  fs.mkdirSync(extra)
  fs.writeFileSync(path.join(extra, 'note.txt'), 'extra repo file\n')
  fs.symlinkSync('/etc/hostname', path.join(extra, 'link-etc'))

  // Fake terraform on PATH (shadows any real installation) and a short timeout
  // so the plan-timeout test stays fast. Both must be set before import:
  // TF_TIMEOUT_MS is read at server module load.
  const fakeBin = path.join(base, 'bin')
  fs.mkdirSync(fakeBin)
  const tfScript = path.join(fakeBin, 'terraform')
  fs.writeFileSync(tfScript, FAKE_TERRAFORM_SCRIPT)
  fs.chmodSync(tfScript, 0o755)

  // Fake git on PATH (shadows any real installation).
  const gitScript = path.join(fakeBin, 'git')
  fs.writeFileSync(gitScript, FAKE_GIT_SCRIPT)
  fs.chmodSync(gitScript, 0o755)

  // Fake cloud CLIs on PATH (shadow any real installation) so /api/cloud/login
  // never touches real accounts; they log args+env to FAKE_CLI_LOG_DIR.
  const awsScript = path.join(fakeBin, 'aws')
  fs.writeFileSync(awsScript, FAKE_AWS_SCRIPT)
  fs.chmodSync(awsScript, 0o755)
  const azCliScript = path.join(fakeBin, 'az')
  fs.writeFileSync(azCliScript, FAKE_AZ_SCRIPT)
  fs.chmodSync(azCliScript, 0o755)
  const gcloudScript = path.join(fakeBin, 'gcloud')
  fs.writeFileSync(gcloudScript, FAKE_GCLOUD_SCRIPT)
  fs.chmodSync(gcloudScript, 0o755)

  // Fake infracost on PATH so /api/tf/cost never downloads price data or needs
  // an API key; it emits a fixed breakdown JSON (or fails via .infracost-fail).
  const infracostScript = path.join(fakeBin, 'infracost')
  fs.writeFileSync(infracostScript, FAKE_INFRACOST_SCRIPT)
  fs.chmodSync(infracostScript, 0o755)

  // Fake Terraform Registry (REGISTRY_BASE points here) so /api/tf/registry/*
  // never touches the network. Versions are intentionally out of order to cover
  // the newest-first sort.
  registryServer = http.createServer((req, res) => {
    const parts = req.url.split('/')
    if (parts.length === 6 && parts[1] === 'v1' && parts[2] === 'modules') {
      const [, , , ns, name, provider] = parts
      // hashicorp/consul/aws mirrors the real registry: versions are plain
      // strings, oldest first. acme/widget/aws covers the object form plus
      // description/downloads passthrough.
      if (ns === 'hashicorp' && name === 'consul' && provider === 'aws') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ namespace: ns, name, provider, versions: ['1.0.0', '1.2.3', '1.1.0'] }))
        return
      }
      if (ns === 'acme' && name === 'widget' && provider === 'aws') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          namespace: ns,
          name,
          provider,
          description: 'A fake widget module for tests',
          downloads: 123456,
          versions: [
            { version: '2.0.0', published_at: '2025-01-01T00:00:00Z' },
            { version: '1.9.0', published_at: '2024-06-01T00:00:00Z' }
          ]
        }))
        return
      }
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise(resolve => registryServer.listen(0, '127.0.0.1', resolve))
  process.env.REGISTRY_BASE = `http://127.0.0.1:${registryServer.address().port}`
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH}`
  // Isolate the global credential store and CLI resolution from this machine.
  process.env.FAKE_CLI_LOG_DIR = path.join(base, 'cli-logs')
  fs.mkdirSync(process.env.FAKE_CLI_LOG_DIR)
  process.env.TF_CODE_CRED_DIR = path.join(base, 'cred-home')
  // '' disables the extra PATH dirs so real CLIs can never shadow the fakes.
  process.env.CLOUD_CLI_EXTRA_PATH = ''
  process.env.TF_TIMEOUT_MS = '2000'
  // Keep the real ~/.tfenv out of these tests: terraform must resolve to the
  // fake binary on PATH. The tfenv suite below re-enables detection with a
  // fake bin dir (TFENV_BIN) since detection is dynamic per request.
  process.env.TFENV_DISABLE = '1'

  // Pin the terminal's instance-scoped token so tests can assert on it and so
  // the env-leak test can verify the server strips it from spawned shells.
  process.env.TERACODE_TERMINAL_TOKEN = 'test-terminal-token-0123456789abcdef'

  process.env.BASE_DIR = root
  serverModule = await import('./server.cjs')
  app = serverModule.default
  startFileWatcher = serverModule.startFileWatcher
  stopFileWatcher = serverModule.stopFileWatcher
})

afterAll(async () => {
  if (stopFileWatcher !== null) stopFileWatcher()
  if (registryServer !== null) await new Promise(resolve => registryServer.close(resolve))
  fs.rmSync(base, { recursive: true, force: true })
})

// Resolves once `file` appears on disk. Synchronizes with gated fake processes
// (readiness markers) instead of fixed sleeps.
const waitForMarker = (file) => new Promise((resolve, reject) => {
  let watcher
  const timer = setTimeout(() => {
    watcher?.close()
    reject(new Error(`Timed out waiting for ${file}`))
  }, 5000)
  const check = () => {
    if (!fs.existsSync(file)) return
    clearTimeout(timer)
    watcher.close()
    resolve()
  }
  watcher = fs.watch(path.dirname(file), check)
  check()
})

describe('GET /api/files', () => {
  it('rejects a missing path param with 400', async () => {
    const res = await request(app).get('/api/files')
    expect(res.status).toBe(400)
  })

  it('rejects an empty path param with 400', async () => {
    const res = await request(app).get('/api/files').query({ path: '' })
    expect(res.status).toBe(400)
  })

  it('lists the root directory', async () => {
    const res = await request(app).get('/api/files').query({ path: root })
    expect(res.status).toBe(200)
    const names = res.body.map(e => e.name)
    expect(names).toContain('hello.txt')
    expect(names).toContain('sub')
    const sub = res.body.find(e => e.name === 'sub')
    expect(sub.isDirectory).toBe(true)
  })

  it('denies paths outside the root with 403', async () => {
    const res = await request(app).get('/api/files').query({ path: '/etc' })
    expect(res.status).toBe(403)
  })

  it('denies traversal with 403', async () => {
    const res = await request(app).get('/api/files').query({ path: '../../..' })
    expect(res.status).toBe(403)
  })

  it('returns 404 for a missing path', async () => {
    const res = await request(app).get('/api/files').query({ path: path.join(root, 'nope') })
    expect(res.status).toBe(404)
  })
})

describe('GET /api/file-content', () => {
  it('reads a text file with mtimeMs', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'hello.txt') })
    expect(res.status).toBe(200)
    expect(res.body.content).toBe('hello world\n')
    expect(typeof res.body.mtimeMs).toBe('number')
  })

  it('returns 404 for a missing file', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'nope.txt') })
    expect(res.status).toBe(404)
  })

  it('rejects a directory with 400', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'sub') })
    expect(res.status).toBe(400)
  })

  it('rejects binary files with 415', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'binary.bin') })
    expect(res.status).toBe(415)
  })

  it('rejects oversized files with 413', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'big.txt') })
    expect(res.status).toBe(413)
  })
})

describe('PUT /api/file-content', () => {
  it('round-trips a save with the current mtime', async () => {
    const p = path.join(root, 'hello.txt')
    const before = await request(app).get('/api/file-content').query({ path: p })
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'updated world\n', mtimeMs: before.body.mtimeMs })
    expect(res.status).toBe(200)
    expect(typeof res.body.mtimeMs).toBe('number')
    const after = await request(app).get('/api/file-content').query({ path: p })
    expect(after.body.content).toBe('updated world\n')
  })

  it('rejects content over the read limit with 413 and keeps the file', async () => {
    const p = path.join(root, 'hello.txt')
    const before = fs.readFileSync(p, 'utf-8')
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'a'.repeat(1024 * 1024 + 1) })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(before)
    const reopen = await request(app).get('/api/file-content').query({ path: p })
    expect(reopen.status).toBe(200)
  })

  it('accepts content just below and exactly at the limit', async () => {
    const p = path.join(root, 'boundary.txt')
    fs.writeFileSync(p, 'seed\n')
    const below = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'a'.repeat(1024 * 1024 - 1) })
    expect(below.status).toBe(200)
    expect(fs.statSync(p).size).toBe(1024 * 1024 - 1)

    const exact = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'a'.repeat(1024 * 1024) })
    expect(exact.status).toBe(200)
    expect(fs.statSync(p).size).toBe(1024 * 1024)
    // A file exactly at the limit can still be reopened by the editor.
    const reopen = await request(app).get('/api/file-content').query({ path: p })
    expect(reopen.status).toBe(200)
    fs.rmSync(p)
  })

  it('measures saved content in UTF-8 bytes, not characters', async () => {
    const p = path.join(root, 'multibyte.txt')
    fs.writeFileSync(p, 'seed\n')
    // 524288 two-byte chars = exactly 1048576 bytes: accepted.
    const atLimit = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: '\u00e9'.repeat(524288) })
    expect(atLimit.status).toBe(200)
    expect(fs.statSync(p).size).toBe(1024 * 1024)

    // One more two-byte char = 1048578 bytes: rejected, file keeps the previous content.
    const before = fs.readFileSync(p, 'utf-8')
    const over = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: '\u00e9'.repeat(524289) })
    expect(over.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(before)
    fs.rmSync(p)
  })

  it('rejects a stale mtime with 409', async () => {
    const p = path.join(root, 'hello.txt')
    const before = await request(app).get('/api/file-content').query({ path: p })
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'conflict\n', mtimeMs: before.body.mtimeMs - 5000 })
    expect(res.status).toBe(409)
  })

  it('rejects a body without path/content with 400', async () => {
    const res = await request(app).put('/api/file-content').send({})
    expect(res.status).toBe(400)
  })

  it('denies writes outside the root with 403', async () => {
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: '/etc/passwd', content: 'x' })
    expect(res.status).toBe(403)
  })

  it('returns 404 when writing a missing file', async () => {
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: path.join(root, 'ghost.txt'), content: 'x' })
    expect(res.status).toBe(404)
  })

  it('writes atomically and leaves no temp files behind', async () => {
    const p = path.join(root, 'atomic.txt')
    fs.writeFileSync(p, 'original\n')
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: p, content: 'rewritten\n' })
    expect(res.status).toBe(200)
    expect(fs.readFileSync(p, 'utf-8')).toBe('rewritten\n')
    const leftovers = fs.readdirSync(root).filter(n => n.includes('.tmp-'))
    expect(leftovers).toEqual([])
  })

  it('preserves the file permission bits across a rewrite', async () => {
    const p = path.join(root, 'atomic-mode.txt')
    fs.writeFileSync(p, 'v1\n')
    fs.chmodSync(p, 0o640)
    const res = await request(app).put('/api/file-content').send({ path: p, content: 'v2\n' })
    expect(res.status).toBe(200)
    expect(fs.statSync(p).mode & 0o777).toBe(0o640)
  })

  it('keeps the original file intact when the write cannot complete', async () => {
    const dir = path.join(root, 'ro-dir')
    fs.mkdirSync(dir)
    const p = path.join(dir, 'locked.txt')
    fs.writeFileSync(p, 'keep me\n')
    fs.chmodSync(dir, 0o555) // no write permission -> temp file creation fails
    try {
      const res = await request(app).put('/api/file-content').send({ path: p, content: 'x\n' })
      expect(res.status).toBe(500)
      expect(fs.readFileSync(p, 'utf-8')).toBe('keep me\n')
      expect(fs.readdirSync(dir)).toEqual(['locked.txt'])
    } finally {
      fs.chmodSync(dir, 0o755)
    }
  })
})

describe('GET /api/search', () => {
  it('rejects an empty query with 400', async () => {
    const res = await request(app).get('/api/search').query({ q: '' })
    expect(res.status).toBe(400)
  })

  it('finds files by name', async () => {
    const res = await request(app).get('/api/search').query({ q: 'hello', path: root })
    expect(res.status).toBe(200)
    expect(res.body.some(r => r.name === 'hello.txt' && !r.isDirectory)).toBe(true)
  })

  it('finds files by content with line numbers', async () => {
    const res = await request(app).get('/api/search').query({ q: 'zebra42', path: root })
    expect(res.status).toBe(200)
    const hit = res.body.find(r => r.name === 'tokenfile.txt')
    expect(hit).toBeDefined()
    expect(hit.matches[0].line).toBe(2)
  })

  it('finds directories by name', async () => {
    const res = await request(app).get('/api/search').query({ q: 'sub', path: root })
    expect(res.status).toBe(200)
    expect(res.body.some(r => r.name === 'sub' && r.isDirectory)).toBe(true)
  })
})

describe('GET /api/search (regex/case/ext filters)', () => {
  let sdir = ''

  beforeAll(() => {
    sdir = path.join(root, 'searchfix')
    fs.mkdirSync(sdir, { recursive: true })
    fs.writeFileSync(path.join(sdir, 'alpha.ts'), 'const Foo = 1\nfoo bar\nFOO baz\n')
    fs.writeFileSync(path.join(sdir, 'beta.md'), 'foo qux\n')
    fs.writeFileSync(path.join(sdir, 'gamma.txt'), 'nothing here\n')
  })

  it('matches case-insensitively by default', async () => {
    const res = await request(app).get('/api/search').query({ q: 'foo', path: sdir })
    expect(res.status).toBe(200)
    const names = res.body.filter(r => !r.isDirectory).map(r => r.name)
    expect(names).toContain('alpha.ts')
    expect(names).toContain('beta.md')
    expect(names).not.toContain('gamma.txt')
  })

  it('honors the case filter', async () => {
    const res = await request(app).get('/api/search').query({ q: 'FOO', path: sdir, case: '1' })
    expect(res.status).toBe(200)
    const hit = res.body.find(r => r.name === 'alpha.ts')
    expect(hit.matches.map(m => m.line)).toEqual([3])
  })

  it('supports regex matching', async () => {
    const res = await request(app).get('/api/search').query({ q: '^const ', path: sdir, regex: '1' })
    expect(res.status).toBe(200)
    const hit = res.body.find(r => r.name === 'alpha.ts')
    expect(hit.matches[0].line).toBe(1)
  })

  it('rejects an invalid regex with 400', async () => {
    const res = await request(app).get('/api/search').query({ q: '[unclosed', path: sdir, regex: '1' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Invalid regular expression')
  })

  it('filters by extension and skips directory results', async () => {
    const res = await request(app).get('/api/search').query({ q: 'foo', path: sdir, ext: 'ts' })
    expect(res.status).toBe(200)
    expect(res.body.every(r => !r.isDirectory)).toBe(true)
    expect(res.body.map(r => r.name)).toEqual(['alpha.ts'])
  })

  it('includes mtimeMs on file results', async () => {
    const res = await request(app).get('/api/search').query({ q: 'foo', path: sdir, ext: 'ts' })
    expect(res.status).toBe(200)
    expect(typeof res.body[0].mtimeMs).toBe('number')
  })
})

describe('POST /api/replace', () => {
  let rdir = ''
  const mkFile = (name, content) => {
    const p = path.join(rdir, name)
    fs.writeFileSync(p, content)
    return p
  }

  beforeAll(() => {
    rdir = path.join(root, 'replacefix')
    fs.mkdirSync(rdir, { recursive: true })
  })

  it('replaces literal matches case-insensitively by default', async () => {
    const p = mkFile('lit.txt', 'foo FOO foo\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: 'foo', replacement: 'bar' })
    expect(res.status).toBe(200)
    expect(res.body.replaced).toBe(3)
    expect(fs.readFileSync(p, 'utf-8')).toBe('bar bar bar\n')
  })

  it('refuses a replacement that grows the file over the read limit', async () => {
    const original = 'a'.repeat(600 * 1024)
    const p = mkFile('grow.txt', original)
    const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement: 'aa' })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(original)
  })

  it('accepts a replacement that lands just below and exactly at the limit', async () => {
    // Doubling 524287 chars = 1048574 bytes: under the limit.
    const pBelow = mkFile('grow-below.txt', 'a'.repeat(524287))
    const below = await request(app).post('/api/replace').send({ path: pBelow, find: 'a', replacement: 'aa' })
    expect(below.status).toBe(200)
    expect(below.body.replaced).toBe(524287)
    expect(fs.statSync(pBelow).size).toBe(1048574)

    // Doubling 524288 chars = exactly 1048576 bytes: at the limit.
    const pExact = mkFile('grow-exact.txt', 'a'.repeat(524288))
    const exact = await request(app).post('/api/replace').send({ path: pExact, find: 'a', replacement: 'aa' })
    expect(exact.status).toBe(200)
    expect(fs.statSync(pExact).size).toBe(1024 * 1024)
  })

  it('refuses a replacement that lands one byte over the limit and keeps the file', async () => {
    // 'b' + doubled 524288 chars = 1048577 bytes: one over.
    const original = 'b' + 'a'.repeat(524288)
    const p = mkFile('grow-over.txt', original)
    const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement: 'aa' })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(original)
  })

  it('measures the replaced result in UTF-8 bytes, not characters', async () => {
    // Each of 524288 matches becomes a two-byte char = exactly the limit.
    const pExact = mkFile('grow-mb-exact.txt', 'a'.repeat(524288))
    const exact = await request(app)
      .post('/api/replace')
      .send({ path: pExact, find: 'a', replacement: '\u00e9' })
    expect(exact.status).toBe(200)
    expect(fs.statSync(pExact).size).toBe(1024 * 1024)

    // One more match = 1048578 bytes: rejected, file unchanged.
    const original = 'a'.repeat(524289)
    const pOver = mkFile('grow-mb-over.txt', original)
    const over = await request(app)
      .post('/api/replace')
      .send({ path: pOver, find: 'a', replacement: '\u00e9' })
    expect(over.status).toBe(413)
    expect(fs.readFileSync(pOver, 'utf-8')).toBe(original)
  })

  it('rejects a huge expansion without building the result first', async () => {
    // Final size would be ~600 KB x 200 KB per match (~120 GB). The exact-size
    // pre-check must refuse this before any large allocation; without it this
    // request would exhaust memory or time out.
    const original = 'a'.repeat(600 * 1024)
    const p = mkFile('grow-huge.txt', original)
    const res = await request(app)
      .post('/api/replace')
      .send({ path: p, find: 'a', replacement: 'x'.repeat(200_000) })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(original)
  })

  it('still refuses a "$"-pattern replacement that grows the file over the limit', async () => {
    // $& expands per match and its output must respect the same limit.
    const original = 'a'.repeat(600 * 1024)
    const p = mkFile('grow-dollar.txt', original)
    const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement: '$&$&' })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(original)
  })

  it('accepts surrogate pairs formed across replacement boundaries', async () => {
    const original = 'a'.repeat(180000)
    const replacement = String.fromCharCode(0xde00, 0xd83d)
    const expected = original.split('a').join(replacement)
    expect(Buffer.byteLength(expected, 'utf-8')).toBe(720002)
    const p = mkFile('surrogate-boundaries.txt', original)
    const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement, caseSensitive: true })
    expect(res.status).toBe(200)
    expect(fs.readFileSync(p, 'utf-8')).toBe(Buffer.from(expected, 'utf-8').toString('utf-8'))
  })

  it('rejects a large literal dollar replacement before allocating it', async () => {
    const original = 'a'.repeat(10000)
    const p = mkFile('literal-dollar-huge.txt', original)
    const res = await request(app).post('/api/replace').send({
      path: p, find: 'a', replacement: '$' + 'x'.repeat(60000), caseSensitive: true
    })
    expect(res.status).toBe(413)
    expect(fs.readFileSync(p, 'utf-8')).toBe(original)
  })

  it('rejects large prefix and suffix substitutions before constructing the output', async () => {
    const original = 'a'.repeat(50000)
    for (const [name, replacement] of [['prefix', '$`'], ['suffix', "$'"]]) {
      const p = mkFile(`grow-${name}.txt`, original)
      const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement, regex: true })
      expect(res.status).toBe(413)
      expect(fs.readFileSync(p, 'utf-8')).toBe(original)
    }
  })

  it('measures prefix substitutions on both sides of the limit', async () => {
    const replacement = '$`'
    const below = 'a'.repeat(1448)
    const expected = below.replace(/a/g, replacement)
    expect(Buffer.byteLength(expected)).toBeLessThanOrEqual(1024 * 1024)
    const belowPath = mkFile('prefix-below.txt', below)
    const ok = await request(app).post('/api/replace').send({ path: belowPath, find: 'a', replacement, regex: true })
    expect(ok.status).toBe(200)
    expect(fs.readFileSync(belowPath, 'utf-8')).toBe(expected)

    const above = 'a'.repeat(1449)
    expect(Buffer.byteLength(above.replace(/a/g, replacement))).toBeGreaterThan(1024 * 1024)
    const abovePath = mkFile('prefix-above.txt', above)
    const rejected = await request(app).post('/api/replace').send({ path: abovePath, find: 'a', replacement, regex: true })
    expect(rejected.status).toBe(413)
    expect(fs.readFileSync(abovePath, 'utf-8')).toBe(above)
  })

  it('handles repeated empty capture expansions without constructing large intermediates', async () => {
    const original = 'ab'.repeat(15000)
    const p = mkFile('empty-captures.txt', original)
    const res = await request(app).post('/api/replace').send({
      path: p, find: '()(a|b)', replacement: '$1'.repeat(30000), regex: true
    })
    expect(res.status).toBe(200)
    expect(res.body.replaced).toBe(30000)
    expect(fs.readFileSync(p, 'utf-8')).toBe('')
  })

  it('preserves JavaScript replacement semantics for captures, zero-width matches, and literal dollars', async () => {
    const cases = [
      { text: 'ab a', find: '(a)(b)?', replacement: '$$-$&-$1-$2-$01-$12-$99', regex: true, caseSensitive: true },
      { text: 'aA', find: '(?<word>a)', replacement: '$<word>-$<missing>-$1', regex: true, caseSensitive: false },
      { text: 'abcdefghij', find: '(a)(b)(c)(d)(e)(f)(g)(h)(i)(j)', replacement: '$10-$09-$01-$12', regex: true, caseSensitive: true },
      { text: 'aba', find: 'a', replacement: '$`|$\'|$&', regex: true, caseSensitive: true },
      { text: 'aa', find: '(?=a)', replacement: 'x', regex: true, caseSensitive: true },
      { text: '😀😀', find: '(?=.)', replacement: 'x', regex: true, caseSensitive: true },
      { text: 'a.A.a', find: '.', replacement: '$1', regex: false, caseSensitive: true },
      { text: 'a.A.a', find: 'a', replacement: '$&$$', regex: false, caseSensitive: false }
    ]
    for (const [index, c] of cases.entries()) {
      let expected
      let matches
      if (c.regex) {
        const pattern = new RegExp(c.find, c.caseSensitive ? 'g' : 'gi')
        expected = c.text.replace(pattern, c.replacement)
        matches = c.text.match(pattern)?.length ?? 0
      } else if (c.caseSensitive) {
        const pieces = c.text.split(c.find)
        expected = pieces.join(c.replacement)
        matches = pieces.length - 1
      } else {
        const escaped = c.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const pattern = new RegExp(escaped, 'gi')
        expected = c.text.replace(pattern, c.replacement)
        matches = c.text.match(pattern)?.length ?? 0
      }
      const p = mkFile(`replace-semantics-${index}.txt`, c.text)
      const res = await request(app).post('/api/replace').send({ path: p, ...c })
      expect(res.status).toBe(200)
      expect(res.body.replaced).toBe(expected === c.text ? 0 : matches)
      // File writes encode lone UTF-16 surrogates as replacement characters.
      expect(fs.readFileSync(p, 'utf-8')).toBe(Buffer.from(expected, 'utf-8').toString('utf-8'))
    }
  })

  it('replaces case-sensitively when requested', async () => {
    const p = mkFile('cs.txt', 'foo FOO foo\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: 'FOO', replacement: 'baz', caseSensitive: true })
    expect(res.status).toBe(200)
    expect(res.body.replaced).toBe(1)
    expect(fs.readFileSync(p, 'utf-8')).toBe('foo baz foo\n')
  })

  it('supports regex with backreferences', async () => {
    const p = mkFile('re.txt', 'a=1 b=2 c=3\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: '(\\w+)=(\\d+)', replacement: '$2 $1', regex: true })
    expect(res.status).toBe(200)
    expect(res.body.replaced).toBe(3)
    expect(fs.readFileSync(p, 'utf-8')).toBe('1 a 2 b 3 c\n')
  })

  it('reports replaced:0 when nothing matches and leaves the file untouched', async () => {
    const p = mkFile('none.txt', 'hello\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: 'zzz', replacement: 'x' })
    expect(res.status).toBe(200)
    expect(res.body.replaced).toBe(0)
    expect(fs.readFileSync(p, 'utf-8')).toBe('hello\n')
  })

  it('rejects a stale mtime with 409', async () => {
    const p = mkFile('conflict.txt', 'foo\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: 'foo', replacement: 'bar', mtimeMs: Date.now() - 60_000 })
    expect(res.status).toBe(409)
  })

  it('rejects an invalid regex with 400', async () => {
    const p = mkFile('badre.txt', 'x\n')
    const res = await request(app).post('/api/replace').send({ path: p, find: '[unclosed', replacement: 'y', regex: true })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('Invalid regular expression')
  })

  it('rejects a missing find with 400', async () => {
    const res = await request(app).post('/api/replace').send({ path: path.join(rdir, 'x.txt'), replacement: 'y' })
    expect(res.status).toBe(400)
  })

  it('denies writes outside the root with 403', async () => {
    const res = await request(app).post('/api/replace').send({ path: '/etc/passwd', find: 'a', replacement: 'b' })
    expect(res.status).toBe(403)
  })

  it('returns 415 for a binary file', async () => {
    const p = mkFile('bin.dat', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    const res = await request(app).post('/api/replace').send({ path: p, find: 'a', replacement: 'b' })
    expect(res.status).toBe(415)
  })

  it('returns 404 for a missing file', async () => {
    const res = await request(app).post('/api/replace').send({ path: path.join(rdir, 'ghost.txt'), find: 'a', replacement: 'b' })
    expect(res.status).toBe(404)
  })
})

describe('CORS', () => {
  it('allows the Vite dev origin', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ path: root })
      .set('Origin', 'http://localhost:5173')
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173')
  })

  it('sends no CORS header for a foreign origin', async () => {
    const res = await request(app)
      .get('/api/files')
      .query({ path: root })
      .set('Origin', 'http://evil.example')
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('answers the PUT preflight for an allowed origin', async () => {
    const res = await request(app)
      .options('/api/file-content')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'content-type')
    expect(res.status).toBe(204)
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(res.headers['access-control-allow-methods']).toContain('PUT')
  })
})

describe('symlink escape (F1)', () => {
  it('blocks an absolute symlink pointing outside the root', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'link-etc') })
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('hostname')
  })

  it('blocks a relative symlink escaping the root', async () => {
    const res = await request(app).get('/api/file-content').query({ path: path.join(root, 'link-out') })
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('OUTSIDE SECRET')
  })

  it('blocks listing a symlinked directory that escapes the root', async () => {
    const res = await request(app).get('/api/files').query({ path: path.join(root, 'link-dir') })
    expect(res.status).toBe(403)
  })

  it('blocks writing through a symlink to an outside file', async () => {
    const res = await request(app)
      .put('/api/file-content')
      .send({ path: path.join(root, 'link-out'), content: 'PWNED\n' })
    expect(res.status).toBe(403)
    expect(fs.readFileSync(path.join(base, 'outside.txt'), 'utf-8')).toBe('OUTSIDE SECRET\n')
  })

  it('blocks deleting through a symlink to an outside file', async () => {
    const res = await request(app).delete('/api/files').query({ path: path.join(root, 'link-out') })
    expect(res.status).toBe(403)
    expect(fs.readFileSync(path.join(base, 'outside.txt'), 'utf-8')).toBe('OUTSIDE SECRET\n')
  })
})

describe('POST /api/files (create)', () => {
  it('creates a file with content', async () => {
    const p = path.join(root, 'created.txt')
    const res = await request(app).post('/api/files').send({ path: p, type: 'file', content: 'new\n' })
    expect(res.status).toBe(200)
    expect(res.body.isDirectory).toBe(false)
    expect(fs.readFileSync(p, 'utf-8')).toBe('new\n')
  })

  it('creates a directory', async () => {
    const p = path.join(root, 'created-dir')
    const res = await request(app).post('/api/files').send({ path: p, type: 'directory' })
    expect(res.status).toBe(200)
    expect(res.body.isDirectory).toBe(true)
    expect(fs.statSync(p).isDirectory()).toBe(true)
  })

  it('rejects an existing target with 409', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: path.join(root, 'hello.txt'), type: 'file' })
    expect(res.status).toBe(409)
  })

  it('rejects a missing or invalid body with 400', async () => {
    const res = await request(app).post('/api/files').send({ type: 'file' })
    expect(res.status).toBe(400)
    const badType = await request(app)
      .post('/api/files')
      .send({ path: path.join(root, 'x.txt'), type: 'symlink' })
    expect(badType.status).toBe(400)
  })

  it('denies creation outside the root with 403', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: path.join(base, 'evil.txt'), type: 'file' })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'evil.txt'))).toBe(false)
  })

  it('denies creation via traversal with 403', async () => {
    const res = await request(app).post('/api/files').send({ path: '../escape.txt', type: 'file' })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'escape.txt'))).toBe(false)
  })

  it('denies creation through a symlinked parent with 403', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: path.join(root, 'link-dir', 'evil.txt'), type: 'file' })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'evil.txt'))).toBe(false)
  })

  it('denies an absolute target outside the root with 403', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: '/etc/hostname-evil', type: 'file' })
    expect(res.status).toBe(403)
  })

  it('rejects content larger than the size limit with 413 and creates nothing', async () => {
    const p = path.join(root, 'huge.txt')
    const res = await request(app)
      .post('/api/files')
      .send({ path: p, type: 'file', content: 'a'.repeat(1_200_000) }) // > 1 MB limit
    expect(res.status).toBe(413)
    expect(fs.existsSync(p)).toBe(false)
  })

  it('creates a file exactly at the limit and rejects one byte over', async () => {
    const exact = path.join(root, 'boundary-create.txt')
    const ok = await request(app)
      .post('/api/files')
      .send({ path: exact, type: 'file', content: 'a'.repeat(1024 * 1024) })
    expect(ok.status).toBe(200)
    expect(fs.statSync(exact).size).toBe(1024 * 1024)
    fs.rmSync(exact)

    const over = path.join(root, 'boundary-create-over.txt')
    const res = await request(app)
      .post('/api/files')
      .send({ path: over, type: 'file', content: 'a'.repeat(1024 * 1024 + 1) })
    expect(res.status).toBe(413)
    // A rejected creation must not leave a file behind.
    expect(fs.existsSync(over)).toBe(false)
  })

  it('measures created content in UTF-8 bytes, not characters', async () => {
    const p = path.join(root, 'multibyte-create.txt')
    // 524289 two-byte chars = 1048578 bytes > limit: rejected, nothing created.
    const res = await request(app)
      .post('/api/files')
      .send({ path: p, type: 'file', content: '\u00e9'.repeat(524289) })
    expect(res.status).toBe(413)
    expect(fs.existsSync(p)).toBe(false)

    // 524288 two-byte chars = exactly the limit in bytes: created.
    const ok = await request(app)
      .post('/api/files')
      .send({ path: p, type: 'file', content: '\u00e9'.repeat(524288) })
    expect(ok.status).toBe(200)
    expect(fs.statSync(p).size).toBe(1024 * 1024)
    fs.rmSync(p)
  })

  it('returns 404 when the parent directory does not exist', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: path.join(root, 'nope', 'x.txt'), type: 'file' })
    expect(res.status).toBe(404)
    expect(fs.existsSync(path.join(root, 'nope'))).toBe(false)
  })

  it('refuses to create over an existing symlink without touching its target', async () => {
    const target = path.join(root, 'link-target.txt')
    fs.writeFileSync(target, 'precious\n')
    const link = path.join(root, 'link-conflict')
    fs.symlinkSync('link-target.txt', link)
    const res = await request(app)
      .post('/api/files')
      .send({ path: link, type: 'file', content: 'overwrite\n' })
    expect(res.status).toBe(409)
    // Without the lstat check, writeFileSync would follow the link and clobber its target.
    expect(fs.readFileSync(target, 'utf-8')).toBe('precious\n')
  })

  it('denies creation at a symlink that points outside the root with 403', async () => {
    const res = await request(app)
      .post('/api/files')
      .send({ path: path.join(root, 'link-out'), type: 'file' })
    expect(res.status).toBe(403)
    expect(fs.readFileSync(path.join(base, 'outside.txt'), 'utf-8')).toBe('OUTSIDE SECRET\n')
  })
})

describe('POST /api/rename', () => {
  it('renames a file within the root', async () => {
    const from = path.join(root, 'rename-me.txt')
    fs.writeFileSync(from, 'x\n')
    const to = path.join(root, 'renamed.txt')
    const res = await request(app).post('/api/rename').send({ from, to })
    expect(res.status).toBe(200)
    expect(fs.existsSync(from)).toBe(false)
    expect(fs.readFileSync(to, 'utf-8')).toBe('x\n')
  })

  it('moves a file into a subdirectory', async () => {
    const from = path.join(root, 'move-me.txt')
    fs.writeFileSync(from, 'y\n')
    const to = path.join(root, 'sub', 'moved.txt')
    const res = await request(app).post('/api/rename').send({ from, to })
    expect(res.status).toBe(200)
    expect(fs.readFileSync(to, 'utf-8')).toBe('y\n')
  })

  it('rejects an existing destination with 409', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(root, 'hello.txt'), to: path.join(root, 'tokenfile.txt') })
    expect(res.status).toBe(409)
  })

  it('denies renaming outside the root with 403', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(root, 'hello.txt'), to: path.join(base, 'stolen.txt') })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'stolen.txt'))).toBe(false)
  })

  it('returns 404 for a missing source', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(root, 'ghost.txt'), to: path.join(root, 'ghost2.txt') })
    expect(res.status).toBe(404)
  })

  it('rejects renaming a directory into its own subtree with 400', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(root, 'sub'), to: path.join(root, 'sub', 'inner') })
    expect(res.status).toBe(400)
  })

  it('renames a directory and keeps its children intact', async () => {
    const from = path.join(root, 'dir-a')
    fs.mkdirSync(from)
    fs.writeFileSync(path.join(from, 'child.txt'), 'c\n')
    const to = path.join(root, 'dir-b')
    const res = await request(app).post('/api/rename').send({ from, to })
    expect(res.status).toBe(200)
    expect(res.body.isDirectory).toBe(true)
    expect(fs.existsSync(from)).toBe(false)
    expect(fs.readFileSync(path.join(to, 'child.txt'), 'utf-8')).toBe('c\n')
  })

  it('denies a source outside the root with 403', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(base, 'outside.txt'), to: path.join(root, 'stolen2.txt') })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'outside.txt'))).toBe(true)
    expect(fs.existsSync(path.join(root, 'stolen2.txt'))).toBe(false)
  })

  it('rejects a body missing from/to with 400', async () => {
    const res = await request(app).post('/api/rename').send({ to: path.join(root, 'x.txt') })
    expect(res.status).toBe(400)
  })

  it('denies a destination through a symlinked parent with 403', async () => {
    const res = await request(app)
      .post('/api/rename')
      .send({ from: path.join(root, 'hello.txt'), to: path.join(root, 'link-dir', 'evil2.txt') })
    expect(res.status).toBe(403)
    expect(fs.existsSync(path.join(base, 'evil2.txt'))).toBe(false)
  })
})

describe('DELETE /api/files', () => {
  it('deletes a file', async () => {
    const p = path.join(root, 'doomed.txt')
    fs.writeFileSync(p, 'bye\n')
    const res = await request(app).delete('/api/files').query({ path: p })
    expect(res.status).toBe(200)
    expect(fs.existsSync(p)).toBe(false)
  })

  it('deletes a directory recursively', async () => {
    const dir = path.join(root, 'doomed-dir')
    fs.mkdirSync(path.join(dir, 'inner'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'inner', 'f.txt'), 'x\n')
    const res = await request(app).delete('/api/files').query({ path: dir })
    expect(res.status).toBe(200)
    expect(fs.existsSync(dir)).toBe(false)
  })

  it('refuses to delete the allowed root with 403', async () => {
    const res = await request(app).delete('/api/files').query({ path: root })
    expect(res.status).toBe(403)
    expect(fs.existsSync(root)).toBe(true)
  })

  it('denies deletion outside the root with 403', async () => {
    const res = await request(app).delete('/api/files').query({ path: base })
    expect(res.status).toBe(403)
    expect(fs.existsSync(base)).toBe(true)
  })

  it('returns 404 for a missing path', async () => {
    const res = await request(app).delete('/api/files').query({ path: path.join(root, 'ghost.txt') })
    expect(res.status).toBe(404)
  })

  it('rejects a missing path param with 400', async () => {
    const res = await request(app).delete('/api/files')
    expect(res.status).toBe(400)
  })

  it('deletes a nested file while keeping the parent directory', async () => {
    const dir = path.join(root, 'del-nested')
    fs.mkdirSync(dir)
    const p = path.join(dir, 'f.txt')
    fs.writeFileSync(p, 'x\n')
    const res = await request(app).delete('/api/files').query({ path: p })
    expect(res.status).toBe(200)
    expect(fs.existsSync(p)).toBe(false)
    expect(fs.statSync(dir).isDirectory()).toBe(true)
  })
})

describe('POST /api/tf/run', () => {
  // root is only known after the top-level beforeAll runs, so resolve lazily.
  const tfDir = (name) => path.join(root, 'tf', name)

  it('rejects a missing command with 400', async () => {
    const res = await request(app).post('/api/tf/run').send({ path: tfDir('plan') })
    expect(res.status).toBe(400)
  })

  it('rejects an unknown command (destroy is not whitelisted) with 400', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'destroy', path: tfDir('plan') })
    expect(res.status).toBe(400)
  })

  it('rejects a prototype-polluting command name with 400', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'constructor', path: tfDir('plan') })
    expect(res.status).toBe(400)
  })

  it('rejects a missing path with 400', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'plan' })
    expect(res.status).toBe(400)
  })

  it('denies paths outside the root with 403', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: '/etc' })
    expect(res.status).toBe(403)
  })

  it('denies running through a symlink escaping the root with 403', async () => {
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'plan', path: path.join(root, 'link-dir') })
    expect(res.status).toBe(403)
  })

  it('returns 404 for a missing directory', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: path.join(root, 'nope') })
    expect(res.status).toBe(404)
  })

  it('rejects a file (not directory) with 400', async () => {
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'plan', path: path.join(root, 'hello.txt') })
    expect(res.status).toBe(400)
  })

  it('fmt rewrites .tf files and returns before/after content', async () => {
    const dir = tfDir('fmt')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "a" "b" {\n  count = 1   \n}\n')
    fs.mkdirSync(path.join(dir, 'sub'))
    fs.writeFileSync(path.join(dir, 'sub', 'clean.tf'), 'output "ok" {}\n')

    const res = await request(app).post('/api/tf/run').send({ command: 'fmt', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.command).toBe('fmt')
    expect(res.body.changedFiles).toHaveLength(1)
    const changed = res.body.changedFiles[0]
    expect(changed.path.endsWith(path.join('tf', 'fmt', 'main.tf'))).toBe(true)
    expect(changed.before).toBe('resource "a" "b" {\n  count = 1   \n}\n')
    expect(changed.after).toBe('resource "a" "b" {\n  count = 1\n}\n')
    expect(fs.readFileSync(path.join(dir, 'main.tf'), 'utf-8')).toBe(changed.after)
  })

  it('fmt reports no changes when everything is already formatted', async () => {
    const dir = tfDir('fmt')
    const res = await request(app).post('/api/tf/run').send({ command: 'fmt', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.changedFiles).toHaveLength(0)
  })

  it('validate reports a valid configuration', async () => {
    const dir = tfDir('valid')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "ok" "fine" {}\n')
    const res = await request(app).post('/api/tf/run').send({ command: 'validate', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    // Colored output is returned verbatim; the phrase reads cleanly stripped.
    expect(res.body.output).toContain('\u001b[32m')
    expect(stripAnsi(res.body.output)).toContain('Success! The configuration is valid.')
  })

  it('validate reports a failing exit code and error output for an invalid configuration', async () => {
    const dir = tfDir('invalid')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "bad" "x" {\n  value = INVALID\n}\n')
    const res = await request(app).post('/api/tf/run').send({ command: 'validate', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(1)
    expect(res.body.output).toContain('Invalid reference')
  })

  it('plan returns output and exit code', async () => {
    const dir = tfDir('plan')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "p" "q" {}\n')
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(res.body.timedOut).toBe(false)
    // "Plan:" is bold in the recorded fixture, so assert on the stripped text.
    expect(stripAnsi(res.body.output)).toContain('Plan: 2 to add')
  })

  it('rejects a concurrent run for the same directory with 409', async () => {
    const dir = tfDir('plan')
    const [a, b] = await Promise.all([
      request(app).post('/api/tf/run').send({ command: 'plan', path: dir }),
      request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
  })

  it('refuses a git checkout in the project while terraform is running', async () => {
    const dir = tfDir('locked')
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
    // Gate the plan so it is provably in flight (marker) before the git attempt.
    const gate = path.join(dir, '.plan-gate')
    execFileSync('mkfifo', [gate])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: dir }).then(r => r)
    await waitForMarker(path.join(dir, '.plan-ready'))
    try {
      const checkout = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
      expect(checkout.status).toBe(409)
      expect(checkout.body.error).toContain('terraform')
      // The blocked checkout must not have reached git itself.
      expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await plan
  })

  it('refuses a git checkout at the repository root while terraform runs in a folder inside it', async () => {
    const repoRoot = tfDir('locked-repo')
    const project = path.join(repoRoot, 'infra')
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    fs.writeFileSync(path.join(repoRoot, '.git', 'toplevel'), `${repoRoot}\n`)
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'main.tf'), 'resource "s" "t" {}\n')
    const gate = path.join(project, '.plan-gate')
    execFileSync('mkfifo', [gate])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: project }).then(r => r)
    await waitForMarker(path.join(project, '.plan-ready'))
    try {
      const checkout = await request(app).post('/api/git/checkout').send({ path: repoRoot, ref: 'other' })
      expect(checkout.status).toBe(409)
      expect(fs.existsSync(path.join(repoRoot, '.git', 'op-log'))).toBe(false)
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await plan
  })

  it('refuses a git checkout in one folder while terraform runs in a sibling folder of the same repository', async () => {
    const repoRoot = tfDir('locked-siblings')
    const subA = path.join(repoRoot, 'sub-a')
    const subB = path.join(repoRoot, 'sub-b')
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    // Each folder resolves --show-toplevel to the shared repository root.
    for (const sub of [subA, subB]) {
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, 'main.tf'), 'resource "s" "t" {}\n')
      fs.mkdirSync(path.join(sub, '.git'))
      fs.writeFileSync(path.join(sub, '.git', 'toplevel'), `${repoRoot}\n`)
    }
    const gate = path.join(subB, '.plan-gate')
    execFileSync('mkfifo', [gate])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: subB }).then(r => r)
    await waitForMarker(path.join(subB, '.plan-ready'))
    try {
      // A checkout in sub-a rewrites tracked files across the whole working tree.
      const checkout = await request(app).post('/api/git/checkout').send({ path: subA, ref: 'other' })
      expect(checkout.status).toBe(409)
      expect(checkout.body.error).toContain('terraform')
      // The blocked checkout must not have reached git itself.
      expect(fs.existsSync(path.join(subA, '.git', 'op-log'))).toBe(false)
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await plan
  })

  it('refuses a terraform run in one folder while a git checkout runs in a sibling folder of the same repository', async () => {
    const repoRoot = tfDir('locked-siblings-rev')
    const subA = path.join(repoRoot, 'sub-a')
    const subB = path.join(repoRoot, 'sub-b')
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    for (const sub of [subA, subB]) {
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, 'main.tf'), 'resource "s" "t" {}\n')
      fs.mkdirSync(path.join(sub, '.git'))
      fs.writeFileSync(path.join(sub, '.git', 'toplevel'), `${repoRoot}\n`)
    }
    // Hold the checkout in flight so its lock is provably taken before the plan.
    const gate = path.join(subA, '.git', 'op-gate-checkout')
    execFileSync('mkfifo', [gate])
    const checkout = request(app).post('/api/git/checkout').send({ path: subA, ref: 'other' }).then(r => r)
    await waitForMarker(path.join(subA, '.git', 'op-ready'))
    try {
      const plan = await request(app).post('/api/tf/run').send({ command: 'plan', path: subB })
      expect(plan.status).toBe(409)
      expect(plan.body.error).toContain('git')
      // The blocked plan must not have reached terraform itself.
      expect(fs.existsSync(path.join(subB, '.plan-args'))).toBe(false)
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await checkout
  })

  it('treats a folder literally named ..project as inside its parent for the busy lock', async () => {
    const repoRoot = tfDir('dotdot-project')
    const project = path.join(repoRoot, '..project')
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    fs.writeFileSync(path.join(repoRoot, '.git', 'toplevel'), `${repoRoot}\n`)
    fs.mkdirSync(project)
    fs.writeFileSync(path.join(project, 'main.tf'), 'resource "s" "t" {}\n')
    const gate = path.join(project, '.plan-gate')
    execFileSync('mkfifo', [gate])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: project }).then(r => r)
    await waitForMarker(path.join(project, '.plan-ready'))
    try {
      const checkout = await request(app).post('/api/git/checkout').send({ path: repoRoot, ref: 'other' })
      expect(checkout.status).toBe(409)
      expect(checkout.body.error).toContain('terraform')
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await plan
  })

  it('kills a plan that exceeds the timeout', async () => {
    const dir = tfDir('slow')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
    fs.writeFileSync(path.join(dir, '.slow-plan'), '')
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.timedOut).toBe(true)
    expect(res.body.exitCode).toBeNull()
  }, 15_000)
})

describe('POST /api/tf/run (lifecycle)', () => {
  const tfDir = (name) => path.join(root, 'tf', name)

  it('init runs with fixed args and reports success', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, '.init-log'), { force: true })
    const res = await request(app).post('/api/tf/run').send({ command: 'init', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(res.body.output).toContain('successfully initialized')
    expect(fs.readFileSync(path.join(dir, '.init-log'), 'utf-8').trim()).toBe('init -input=false')
  })

  it('plan parses the text output into a per-action summary', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, '.plan-nochanges'), { force: true })
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    // Counted from the per-resource header lines (create / update / replace) —
    // parsed from the ANSI-stripped copy of this colored output.
    expect(res.body.summary).toEqual({ add: 1, update: 1, replace: 1, destroy: 0 })
    // The raw shell output is returned verbatim, colors included (green +,
    // yellow ~, red -, bold headers); stripped it reads like a terminal.
    expect(res.body.output).toContain('\u001b[32m')
    expect(res.body.output).toContain('\u001b[33m')
    expect(res.body.output).toContain('\u001b[31m')
    expect(stripAnsi(res.body.output)).toContain('# aws_instance.web will be created')
    expect(stripAnsi(res.body.output)).toContain('Plan: 2 to add, 1 to change, 1 to destroy.')
  })

  it('plan reports a zero summary when nothing changes', async () => {
    const dir = tfDir('valid')
    fs.writeFileSync(path.join(dir, '.plan-nochanges'), '')
    try {
      const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(res.status).toBe(200)
      expect(res.body.summary).toEqual({ add: 0, update: 0, replace: 0, destroy: 0 })
      expect(res.body.output).toContain('No changes.')
    } finally {
      fs.rmSync(path.join(dir, '.plan-nochanges'), { force: true })
    }
  })

  it('renders raw JSON only on request for the same private plan', async () => {
    const dir = tfDir('valid')
    const plan = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
    expect(plan.status).toBe(200)
    expect(plan.body.previewId).toMatch(/^[a-f0-9]{32}$/)
    expect(JSON.stringify(plan.body)).not.toContain('dummy-plan-secret')
    const planArgs = fs.readFileSync(path.join(dir, '.plan-args'), 'utf-8')
    const json = await request(app).post('/api/tf/plan-json').send({ path: dir, previewId: plan.body.previewId })
    expect(json.status).toBe(200)
    expect(json.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(json.body.rawJson).planned_values.outputs.secret.value).toBe('dummy-plan-secret')
    expect(fs.readFileSync(path.join(dir, '.plan-args'), 'utf-8')).toBe(planArgs)
    expect((await request(app).post('/api/tf/plan-json').send({ path: dir, previewId: 'bad' })).status).toBe(400)
    expect((await request(app).post('/api/tf/plan-json').send({ path: tfDir('plan'), previewId: plan.body.previewId })).status).toBe(404)
  })

  it('counts resource addresses with spaces in quoted instance keys', async () => {
    const dir = tfDir('valid')
    fs.writeFileSync(path.join(dir, '.plan-spaces'), '')
    try {
      const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(res.body.summary).toEqual({ add: 2, update: 0, replace: 0, destroy: 0 })
    } finally {
      fs.rmSync(path.join(dir, '.plan-spaces'), { force: true })
    }
  })

  it('output returns the text-mode values', async () => {
    const dir = tfDir('valid')
    const res = await request(app).post('/api/tf/run').send({ command: 'output', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(res.body.output).toContain('env = "prod"')
    expect(res.body.output).toContain('(sensitive value)')
    expect(fs.readFileSync(path.join(dir, '.output-args'), 'utf-8').trim()).toBe('output')
    expect(res.body.output).not.toContain('hidden-value')
  })

  it('state-list returns the resource addresses from state', async () => {
    const dir = tfDir('valid')
    const res = await request(app).post('/api/tf/run').send({ command: 'state-list', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.addresses).toEqual(['aws_instance.web', 'module.vpc.aws_subnet.private[0]'])
  })

  it('state-show returns the state for a valid address (including indexed ones)', async () => {
    const dir = tfDir('valid')
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'state-show', path: dir, address: 'module.vpc.aws_subnet.private[0]' })
    expect(res.status).toBe(200)
    expect(res.body.address).toBe('module.vpc.aws_subnet.private[0]')
    expect(res.body.output).toContain('Resource address: module.vpc.aws_subnet.private[0]')
  })

  it.each(['', 'aws_instance.web;rm -rf /', '../etc/passwd', 'a b', '.hidden', 'aws_instance.web/'])(
    'state-show rejects an invalid address (%s) with 400 without spawning terraform',
    async (address) => {
      const dir = tfDir('valid')
      fs.rmSync(path.join(dir, '.apply-log'), { force: true })
      const res = await request(app).post('/api/tf/run').send({ command: 'state-show', path: dir, address })
      expect(res.status).toBe(400)
    },
  )

  it('plan-file writes the execution plan to tf.plan in the directory', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, 'tf.plan'), { force: true })
    const res = await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(fs.existsSync(path.join(dir, 'tf.plan'))).toBe(true)
  })

  it('apply applies the saved plan file with fixed args', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, '.apply-log'), { force: true })
    await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    const res = await request(app).post('/api/tf/run').send({ command: 'apply', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(res.body.output).toContain('Apply complete')
    expect(fs.readFileSync(path.join(dir, '.apply-log'), 'utf-8').trim()).toBe('apply -input=false tf.plan')
  })

  // A fresh project with main.tf and a saved plan from plan-file.
  const plannedProject = async (name, files = {}) => {
    const dir = tfDir(name)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    for (const [file, content] of Object.entries({ 'main.tf': 'resource "s" "t" {}\n', ...files })) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
      fs.writeFileSync(path.join(dir, file), content)
    }
    const plan = await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect(plan.status).toBe(200)
    return dir
  }
  const apply = (dir) => request(app).post('/api/tf/run').send({ command: 'apply', path: dir })

  const editWhilePlanning = async (dir, command, edit) => {
    const gate = path.join(dir, '.plan-gate')
    execFileSync('mkfifo', [gate])
    const ready = waitForMarker(path.join(dir, '.plan-ready'))
    const planning = request(app).post('/api/tf/run').send({ command, path: dir }).then(res => res)
    await ready
    try {
      expect(fs.readFileSync(path.join(dir, '.plan-observed'), 'utf-8')).toContain('resource "s" "t"')
      edit()
    } finally {
      fs.writeFileSync(gate, 'continue\n')
    }
    await planning
  }

  it.each(['plan-file', 'plan-file-destroy'])('refuses %s when the configuration changes while planning', async (command) => {
    const dir = await plannedProject(`stale-during-${command}`)
    await editWhilePlanning(dir, command, () => {
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "changed_during_plan" {}\n')
    })
    expect((await apply(dir)).status).toBe(409)
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it.each(['restore file', 'create and remove file'])('refuses a plan when changes are reverted during planning: %s', async (scenario) => {
    const dir = await plannedProject(`stale-during-revert-${scenario.replaceAll(' ', '-')}`)
    await editWhilePlanning(dir, 'plan-file', () => {
      const main = path.join(dir, 'main.tf')
      const transient = path.join(dir, 'temporary.tf')
      if (scenario === 'restore file') {
        const original = fs.readFileSync(main, 'utf-8')
        fs.writeFileSync(main, 'changed\n')
        fs.writeFileSync(main, original)
      } else {
        fs.writeFileSync(transient, 'temporary\n')
        fs.rmSync(transient)
      }
    })
    expect((await apply(dir)).status).toBe(409)
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it.each(['main.tf', 'selected.tfvars'])('tracks changes to symlinked %s files', async (name) => {
    const dir = await plannedProject(`stale-symlink-${name}`)
    const target = path.join(dir, 'linked-source.txt')
    const link = path.join(dir, name)
    fs.writeFileSync(target, 'original\n')
    fs.rmSync(link, { force: true })
    fs.symlinkSync(target, link)
    expect((await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })).status).toBe(200)
    fs.writeFileSync(target, 'changed\n')
    expect((await apply(dir)).status).toBe(409)
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it('fails closed for configuration symlinks outside the allowed roots', async () => {
    const dir = await plannedProject('stale-external-symlink')
    fs.symlinkSync(path.join(base, 'outside.txt'), path.join(dir, 'external.tf'))
    const res = await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect(res.status).toBe(409)
    expect((await apply(dir)).status).toBe(409)
  })

  it('fails closed for broken configuration symlinks', async () => {
    const dir = await plannedProject('stale-broken-symlink')
    fs.symlinkSync('missing.txt', path.join(dir, 'broken.tf'))
    const res = await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect(res.status).toBe(409)
    expect((await apply(dir)).status).toBe(409)
  })

  it.each(['absolute', 'relative'])('tracks local modules with a %s TF_DATA_DIR', async (kind) => {
    const previous = process.env.TF_DATA_DIR
    const name = `stale-custom-data-dir-${kind}`
    const dir = tfDir(name)
    process.env.TF_DATA_DIR = kind === 'absolute' ? path.join(dir, '.custom-terraform') : '.custom-terraform'
    try {
      const modules = JSON.stringify({ Modules: [
        { Key: '', Dir: '.' },
        { Key: 'net', Source: './modules/net', Dir: 'modules/net' },
      ] })
      await plannedProject(name, {
        'modules/net/main.tf': 'variable "cidr" {}\n',
        '.custom-terraform/modules/modules.json': modules,
      })
      fs.writeFileSync(path.join(dir, 'modules/net/main.tf'), 'variable "cidr" { default = "changed" }\n')
      expect((await apply(dir)).status).toBe(409)
      expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.TF_DATA_DIR
      else process.env.TF_DATA_DIR = previous
    }
  })

  it('fails closed if the module manifest becomes invalid', async () => {
    const dir = await plannedProject('stale-invalid-manifest')
    const manifest = path.join(dir, '.terraform/modules/modules.json')
    fs.mkdirSync(path.dirname(manifest), { recursive: true })
    fs.writeFileSync(manifest, '{invalid json')
    expect((await apply(dir)).status).toBe(409)
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it.each([
    ['invalid json', '{invalid json'],
    ['invalid module entry', JSON.stringify({ Modules: [{ Key: 'net', Source: './modules/net' }] })],
  ])('fails closed before planning if the module manifest contains %s', async (_reason, contents) => {
    const dir = await plannedProject(`stale-invalid-manifest-before-${_reason.replaceAll(' ', '-')}`)
    const manifest = path.join(dir, '.terraform/modules/modules.json')
    fs.mkdirSync(path.dirname(manifest), { recursive: true })
    fs.writeFileSync(manifest, contents)
    const res = await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect(res.status).toBe(409)
    expect((await apply(dir)).status).toBe(409)
  })

  it.each(['plan-file', 'plan-file-destroy'])('reports a stale %s through the streaming endpoint', async (command) => {
    const dir = await plannedProject(`stale-stream-${command}`)
    if (command === 'plan-file-destroy') {
      expect((await request(app).post('/api/tf/run').send({ command, path: dir })).status).toBe(200)
    }
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "changed" {}\n')
    const res = await request(app).get('/api/tf/run-stream').query({ command: 'apply', path: dir })
    expect(res.status).toBe(200)
    expect(res.text).toContain('"status":409')
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it('refuses to apply a saved plan when a .tf file changed after it', async () => {
    const dir = await plannedProject('stale-edit')
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "u" {}\n')
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('main.tf changed after tf.plan')
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)

    await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    expect((await apply(dir)).status).toBe(200)
  })

  it('refuses a stale plan even when the edited file keeps its old timestamp', async () => {
    const dir = await plannedProject('stale-mtime')
    const mainTf = path.join(dir, 'main.tf')
    const { atime, mtime } = fs.statSync(mainTf)
    fs.writeFileSync(mainTf, 'resource "s" "u" {}\n')
    fs.utimesSync(mainTf, atime, mtime) // like cp -p, touch -r or git checkout
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('main.tf changed')
  })

  it('applies when only timestamps changed after the plan', async () => {
    const dir = await plannedProject('stale-touch')
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(path.join(dir, 'main.tf'), later, later)
    expect((await apply(dir)).status).toBe(200)
  })

  it('refuses a stale plan when a configuration file was deleted', async () => {
    const dir = await plannedProject('stale-delete', { 'extra.tf': 'variable "x" {}\n' })
    fs.rmSync(path.join(dir, 'extra.tf'))
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('extra.tf was removed after tf.plan')
  })

  it.each([
    ['main.tf.json', '{"resource":{}}', '{"resource":{"s":{}}}'],
    ['terraform.tfvars.json', '{"x":1}', '{"x":2}'],
    ['prod.auto.tfvars', 'x = 1\n', 'x = 2\n'],
  ])('refuses a stale plan when %s changed', async (file, before, after) => {
    const dir = await plannedProject(`stale-${file}`, { [file]: before })
    fs.writeFileSync(path.join(dir, file), after)
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain(`${file} changed`)
  })

  it('refuses a stale plan when a .tf.json file was added', async () => {
    const dir = await plannedProject('stale-add')
    fs.writeFileSync(path.join(dir, 'override.tf.json'), '{}')
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('override.tf.json was added')
  })

  it('checks configuration files larger than the editor size limit', async () => {
    const big = `# ${'x'.repeat(1024 * 1024 + 10)}\n`
    const dir = await plannedProject('stale-big', { 'big.tf': big })
    fs.writeFileSync(path.join(dir, 'big.tf'), `${big}# edited\n`)
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('big.tf changed')
  })

  it('fails closed when there are too many configuration files to check', async () => {
    const dir = await plannedProject('stale-many')
    for (let i = 0; i < 1000; i++) fs.writeFileSync(path.join(dir, `f${i}.tf`), '')
    await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('Run the plan again')
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
  })

  it('rejects a saved plan replaced before its public path is fingerprinted', async () => {
    const dir = await plannedProject('replacement-before-hash')
    const file = path.join(dir, 'tf.plan')
    const originalOpen = fs.openSync
    let replaced = false
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, ...args) => {
      if (target === file && flags === 'r' && !replaced) {
        replaced = true
        fs.writeFileSync(file + '.replacement', 'different simulated plan')
        fs.renameSync(file + '.replacement', file)
      }
      return originalOpen(target, flags, ...args)
    })
    try {
      await request(app).post('/api/tf/run').send({ command: 'plan-file', path: dir })
    } finally {
      spy.mockRestore()
    }
    expect(replaced).toBe(true)
    expect((await apply(dir)).status).toBe(409)
    expect(fs.existsSync(path.join(dir, '.apply-log'))).toBe(false)
    expect(fs.readdirSync(dir).some(name => name.startsWith('.terracode-plan-'))).toBe(false)
  })

  it('fails closed when tf.plan was not created through plan-file', async () => {
    const dir = await plannedProject('stale-foreign')
    fs.writeFileSync(path.join(dir, 'tf.plan'), 'plan made elsewhere')
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('tf.plan changed')
  })

  it('ignores a nested directory that is its own terraform root', async () => {
    const dir = await plannedProject('stale-nested', { 'other/main.tf': 'resource "a" "b" {}\n' })
    fs.writeFileSync(path.join(dir, 'other', 'main.tf'), 'resource "a" "c" {}\n')
    fs.writeFileSync(path.join(dir, 'other', 'new.tf'), '')
    expect((await apply(dir)).status).toBe(200)
  })

  it('refuses a stale plan when a local module source changed', async () => {
    const modules = JSON.stringify({ Modules: [
      { Key: '', Source: '', Dir: '.' },
      { Key: 'net', Source: './modules/net', Dir: 'modules/net' },
      { Key: 'remote', Source: 'registry.terraform.io/x/y/z', Dir: '.terraform/modules/remote' },
    ] })
    const dir = await plannedProject('stale-module', {
      'modules/net/main.tf': 'variable "cidr" {}\n',
      '.terraform/modules/modules.json': modules,
    })
    fs.writeFileSync(path.join(dir, 'modules', 'net', 'main.tf'), 'variable "cidr" { default = "x" }\n')
    const res = await apply(dir)
    expect(res.status).toBe(409)
    expect(res.body.error).toContain(path.join('modules', 'net', 'main.tf'))
  })

  it('apply fails cleanly when no plan file exists', async () => {
    const dir = tfDir('slow')
    fs.rmSync(path.join(dir, 'tf.plan'), { force: true })
    const res = await request(app).post('/api/tf/run').send({ command: 'apply', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(1)
    expect(res.body.output).toContain('not found')
  })
})

describe('POST /api/tf/run (new commands)', () => {
  const tfDir = (name) => path.join(root, 'tf', name)

  it('version parses the text output into version + platform', async () => {
    const dir = tfDir('valid')
    const res = await request(app).post('/api/tf/run').send({ command: 'version', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.version).toBe('1.9.8')
    expect(res.body.platform).toBe('linux_amd64')
    expect(fs.readFileSync(path.join(dir, '.version-args'), 'utf-8').trim()).toBe('version')
  })

  it('init-upgrade runs init with -upgrade and appends backend-config pairs', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, '.init-log'), { force: true })
    const res = await request(app)
      .post('/api/tf/run')
      .send({
        command: 'init-upgrade',
        path: dir,
        backendConfig: [
          { key: 'bucket', value: 'my-bucket' },
          { key: 'region', value: 'us-east-1' }
        ]
      })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(fs.readFileSync(path.join(dir, '.init-log'), 'utf-8').trim()).toBe(
      'init -input=false -upgrade -backend-config=bucket=my-bucket -backend-config=region=us-east-1'
    )
  })

  it('workspace-list parses names and marks the current workspace', async () => {
    const dir = tfDir('valid')
    const res = await request(app).post('/api/tf/run').send({ command: 'workspace-list', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.workspaces).toEqual([
      { name: 'default', current: true },
      { name: 'staging', current: false },
      { name: 'prod', current: false }
    ])
  })

  it('show-plan renders the saved plan file with fixed args (fails without tf.plan)', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, 'tf.plan'), { force: true })
    const missing = await request(app).post('/api/tf/run').send({ command: 'show-plan', path: dir })
    expect(missing.status).toBe(200)
    expect(missing.body.exitCode).toBe(1)
    expect(missing.body.output).toContain('not found')

    fs.writeFileSync(path.join(dir, 'tf.plan'), '')
    const res = await request(app).post('/api/tf/run').send({ command: 'show-plan', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(fs.readFileSync(path.join(dir, '.show-log'), 'utf-8').trim()).toBe('show tf.plan')
    expect(res.body.output).toContain('will be created')
  })

  it('plan-file-destroy saves a destroy plan to tf.plan', async () => {
    const dir = tfDir('plan')
    fs.rmSync(path.join(dir, 'tf.plan'), { force: true })
    const res = await request(app).post('/api/tf/run').send({ command: 'plan-file-destroy', path: dir })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(fs.existsSync(path.join(dir, 'tf.plan'))).toBe(true)
    expect(fs.readFileSync(path.join(dir, '.plan-args'), 'utf-8').trim()).toMatch(
      /^plan -input=false -destroy -out=.*[\\/]\.terracode-plan-[^\\/]+[\\/]tf\.plan$/
    )
    expect(res.body.output).toContain('1 to destroy')
  })

  it('import passes the address and existing ID as fixed args', async () => {
    const dir = tfDir('valid')
    fs.rmSync(path.join(dir, '.import-log'), { force: true })
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'import', path: dir, address: 'aws_s3_bucket.logs', importId: 'my-bucket-id' })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    expect(res.body.address).toBe('aws_s3_bucket.logs')
    expect(fs.readFileSync(path.join(dir, '.import-log'), 'utf-8').trim()).toBe(
      'import -input=false aws_s3_bucket.logs my-bucket-id'
    )
  })

  it('state-mv passes source and destination addresses', async () => {
    const dir = tfDir('valid')
    fs.rmSync(path.join(dir, '.state-mv-log'), { force: true })
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'state-mv', path: dir, srcAddress: 'aws_instance.web', destAddress: 'aws_instance.web2' })
    expect(res.status).toBe(200)
    expect(res.body.srcAddress).toBe('aws_instance.web')
    expect(res.body.destAddress).toBe('aws_instance.web2')
    expect(fs.readFileSync(path.join(dir, '.state-mv-log'), 'utf-8').trim()).toBe(
      'state mv aws_instance.web aws_instance.web2'
    )
  })

  it('state-rm removes with -force (no interactive prompt)', async () => {
    const dir = tfDir('valid')
    fs.rmSync(path.join(dir, '.state-rm-log'), { force: true })
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'state-rm', path: dir, address: 'aws_instance.web' })
    expect(res.status).toBe(200)
    expect(res.body.address).toBe('aws_instance.web')
    expect(fs.readFileSync(path.join(dir, '.state-rm-log'), 'utf-8').trim()).toBe(
      'state rm -input=false -force aws_instance.web'
    )
  })

  it('console-eval pipes the expression via stdin, never argv', async () => {
    const dir = tfDir('valid')
    fs.rmSync(path.join(dir, '.console-stdin'), { force: true })
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'console-eval', path: dir, expression: '1 + 1' })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)
    // The fake records stdin verbatim; the server appends a trailing newline.
    expect(fs.readFileSync(path.join(dir, '.console-stdin'), 'utf-8')).toBe('1 + 1\n')
    expect(res.body.output).toContain('2')
  })

  it('workspace-new and workspace-select pass the validated name', async () => {
    const dir = tfDir('valid')
    fs.rmSync(path.join(dir, '.ws-log'), { force: true })
    const created = await request(app)
      .post('/api/tf/run')
      .send({ command: 'workspace-new', path: dir, name: 'staging' })
    expect(created.status).toBe(200)
    expect(created.body.name).toBe('staging')
    const selected = await request(app)
      .post('/api/tf/run')
      .send({ command: 'workspace-select', path: dir, name: 'prod' })
    expect(selected.status).toBe(200)
    expect(selected.body.name).toBe('prod')
    // The fake overwrites the log per run; only the last invocation is recorded.
    expect(fs.readFileSync(path.join(dir, '.ws-log'), 'utf-8').trim()).toBe('workspace select prod')
  })

  it.each(['', 'a b', '../escape', 'name;rm -rf /', 'x'.repeat(256)])(
    'rejects an invalid workspace name (%s) with 400 without spawning terraform',
    async (name) => {
      const dir = tfDir('valid')
      fs.rmSync(path.join(dir, '.ws-log'), { force: true })
      const res = await request(app).post('/api/tf/run').send({ command: 'workspace-new', path: dir, name })
      expect(res.status).toBe(400)
    }
  )

  it('import rejects a missing or option-like resource ID with 400', async () => {
    const dir = tfDir('valid')
    for (const importId of ['', '-auto-approve']) {
      const res = await request(app)
        .post('/api/tf/run')
        .send({ command: 'import', path: dir, address: 'aws_s3_bucket.logs', importId })
      expect(res.status).toBe(400)
    }
  })

  it('state-mv rejects an invalid destination address with 400', async () => {
    const dir = tfDir('valid')
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'state-mv', path: dir, srcAddress: 'aws_instance.web', destAddress: '../etc/passwd' })
    expect(res.status).toBe(400)
  })

  it('console-eval rejects empty and oversized expressions with 400', async () => {
    const dir = tfDir('valid')
    for (const expression of ['', '   ', 'a'.repeat(4097)]) {
      const res = await request(app)
        .post('/api/tf/run')
        .send({ command: 'console-eval', path: dir, expression })
      expect(res.status).toBe(400)
    }
  })

  it('rejects var-file for commands that do not accept it with 400', async () => {
    const dir = tfDir('valid')
    fs.writeFileSync(path.join(dir, 'prod.tfvars'), 'env = "prod"\n')
    const res = await request(app).post('/api/tf/run').send({ command: 'output', path: dir, varFile: 'prod.tfvars' })
    expect(res.status).toBe(400)
  })

  it('plan passes an existing var-file and rejects a missing one with 400', async () => {
    const dir = tfDir('plan')
    fs.writeFileSync(path.join(dir, 'prod.tfvars'), 'env = "prod"\n')
    const ok = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir, varFile: 'prod.tfvars' })
    expect(ok.status).toBe(200)
    expect(fs.readFileSync(path.join(dir, '.plan-args'), 'utf-8').trim()).toMatch(
      /^plan -input=false -var-file=prod\.tfvars -out=.+\/plan$/
    )

    const missing = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir, varFile: 'nope.tfvars' })
    expect(missing.status).toBe(400)
  })

  it('rejects a malformed var-file name (traversal) with 400', async () => {
    const dir = tfDir('plan')
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir, varFile: '../evil.tfvars' })
    expect(res.status).toBe(400)
  })

  it('rejects backend-config for non-init commands with 400', async () => {
    const dir = tfDir('plan')
    const res = await request(app)
      .post('/api/tf/run')
      .send({ command: 'plan', path: dir, backendConfig: [{ key: 'bucket', value: 'b' }] })
    expect(res.status).toBe(400)
  })

  it('rejects malformed backend-config pairs with 400', async () => {
    const dir = tfDir('plan')
    for (const backendConfig of [
      [{ key: '', value: 'b' }], // empty key
      [{ key: 'bad key', value: 'b' }], // space in key
      [{ key: 'k', value: 'x'.repeat(513) }], // oversized value
      { not: 'an array' }, // wrong shape
      'not-json{' // undecodable string form (the stream endpoint path)
    ]) {
      const res = await request(app).post('/api/tf/run').send({ command: 'init', path: dir, backendConfig })
      expect(res.status).toBe(400)
    }
  })

  it('run-stream validates the same way and streams new commands (version)', async () => {
    const dir = tfDir('valid')
    const res = await request(app).get('/api/tf/run-stream').query({ command: 'version', path: dir })
    expect(res.status).toBe(200)
    const events = res.text
      .split('\n\n')
      .map(e => e.replace(/^data:\s*/, ''))
      .filter(Boolean)
      .map(line => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
    const done = events.find(e => e.type === 'done')
    expect(done.status).toBe(200)
    expect(done.result.version).toBe('1.9.8')

    // Query-string form of backendConfig is rejected for non-init commands too.
    const bad = await request(app)
      .get('/api/tf/run-stream')
      .query({ command: 'plan', path: dir, backendConfig: JSON.stringify([{ key: 'bucket', value: 'b' }]) })
    expect(bad.status).toBe(400)
  })

  it('streams a plan whose escape sequence and UTF-8 char are split across chunks', async () => {
    const dir = tfDir('split-ansi')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
    fs.writeFileSync(path.join(dir, '.plan-split-ansi'), '')
    try {
      const res = await request(app).get('/api/tf/run-stream').query({ command: 'plan', path: dir })
      expect(res.status).toBe(200)
      const events = res.text
        .split('\n\n')
        .map(e => e.replace(/^data:\s*/, ''))
        .filter(Boolean)
        .map(line => { try { return JSON.parse(line) } catch { return null } })
        .filter(Boolean)
      const chunks = events.filter(e => e.type === 'chunk').map(e => e.text)
      // The fake writes ESC[0 in one chunk and its final 'm' in the next, so at
      // least one streamed chunk ends inside an escape sequence.
      expect(chunks.some(c => c.endsWith('\u001b[0'))).toBe(true)
      // Concatenating the chunks reproduces the full colored output exactly —
      // nothing lost or corrupted at the split points, and the multi-byte ─
      // arrived intact (no U+FFFD replacement characters).
      const joined = chunks.join('')
      expect(joined).toContain('\u001b[1m  # aws_instance.web\u001b[0m will be created')
      expect(joined).toContain('\u2500')
      expect(joined).not.toContain('\ufffd')
      // The summary is parsed from the ANSI-stripped text despite the splits.
      const done = events.find(e => e.type === 'done')
      expect(done.status).toBe(200)
      expect(done.result.summary).toEqual({ add: 1, update: 0, replace: 0, destroy: 0 })
    } finally {
      fs.rmSync(path.join(dir, '.plan-split-ansi'), { force: true })
    }
  }, 15_000)
})

describe('GET /api/tf/state-info', () => {
  const tfDir = (name) => path.join(root, 'tf', name)

  it('reports uninitialized when .terraform is missing', async () => {
    const dir = tfDir('invalid')
    fs.rmSync(path.join(dir, '.terraform'), { recursive: true, force: true })
    fs.rmSync(path.join(dir, 'terraform.tfstate'), { force: true })
    const res = await request(app).get('/api/tf/state-info').query({ path: dir })
    expect(res.status).toBe(200)
    expect(res.body.initialized).toBe(false)
    expect(res.body.backend).toBeNull()
    expect(res.body.localState).toBeNull()
  })

  it('reports the local backend and local state stats', async () => {
    const dir = tfDir('valid')
    fs.mkdirSync(path.join(dir, '.terraform'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.terraform', 'terraform.tfstate'),
      JSON.stringify({ backend: { type: 'local', config: {} } })
    )
    fs.writeFileSync(
      path.join(dir, 'terraform.tfstate'),
      JSON.stringify({ serial: 7, resources: [{}, {}, {}] })
    )
    const res = await request(app).get('/api/tf/state-info').query({ path: dir })
    expect(res.status).toBe(200)
    expect(res.body.initialized).toBe(true)
    expect(res.body.backend.type).toBe('local')
    expect(res.body.localState).toEqual({ exists: true, resources: 3, serial: 7 })
  })

  it('reports a remote backend with credential-looking values redacted', async () => {
    const dir = tfDir('plan')
    fs.mkdirSync(path.join(dir, '.terraform'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.terraform', 'terraform.tfstate'),
      JSON.stringify({
        backend: { type: 's3', config: { bucket: 'my-bucket', region: 'us-east-1', secret_key: 'SUPERSECRET' } }
      })
    )
    const res = await request(app).get('/api/tf/state-info').query({ path: dir })
    expect(res.status).toBe(200)
    expect(res.body.backend.type).toBe('s3')
    expect(res.body.backend.config.bucket).toBe('my-bucket')
    expect(res.body.backend.config.secret_key).toBe('(redacted)')
  })

  it('denies paths outside the root with 403', async () => {
    const res = await request(app).get('/api/tf/state-info').query({ path: '/etc' })
    expect(res.status).toBe(403)
  })
})

describe('GET /api/tf/var-files', () => {
  it('lists top-level tfvars files and flags the auto-loaded ones', async () => {
    const dir = path.join(root, 'tf', 'varfiles')
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'terraform.tfvars'), 'env = "prod"\n')
    fs.writeFileSync(path.join(dir, 'staging.auto.tfvars'), 'env = "staging"\n')
    fs.writeFileSync(path.join(dir, 'prod.tfvars'), 'env = "prod2"\n')
    fs.writeFileSync(path.join(dir, 'sub', 'inner.tfvars'), 'nested — must not appear\n')
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a var file\n')

    const res = await request(app).get('/api/tf/var-files').query({ path: dir })
    expect(res.status).toBe(200)
    expect(res.body.files).toEqual([
      { name: 'prod.tfvars', autoLoaded: false },
      { name: 'staging.auto.tfvars', autoLoaded: true },
      { name: 'terraform.tfvars', autoLoaded: true }
    ])
  })

  it('returns an empty list when there are no tfvars files', async () => {
    const dir = path.join(root, 'tf', 'slow')
    const res = await request(app).get('/api/tf/var-files').query({ path: dir })
    expect(res.status).toBe(200)
    expect(res.body.files).toEqual([])
  })
})

describe('cloud credentials & login (/api/cloud/*)', () => {
  // The global store lives in TF_CODE_CRED_DIR (a fixture dir set in the top
  // beforeAll); fake aws/az/gcloud CLIs on PATH log to FAKE_CLI_LOG_DIR.
  const PASS = 'correct-horse-battery'
  const AWS_CREDS = {
    aws: { accessKeyId: 'AKIAEXAMPLE123', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCyEXAMPLEKEY', sessionToken: '', region: '' }
  }
  const AZURE_CREDS = { azure: { clientId: 'cid-1', clientSecret: 'sec-1', tenantId: 'ten-1', subscriptionId: 'sub-fake' } }
  const SA_JSON = JSON.stringify({ type: 'service_account', project_id: 'demo-project', private_key_id: 'pk-1', client_email: 'sa@demo-project.iam.gserviceaccount.com' })

  const storeFile = () => path.join(process.env.TF_CODE_CRED_DIR, 'credentials.enc')
  const cliLog = (name) => {
    try {
      return fs.readFileSync(path.join(process.env.FAKE_CLI_LOG_DIR, name), 'utf-8')
    } catch {
      return ''
    }
  }

  beforeAll(() => {
    fs.mkdirSync(path.join(root, 'tf', 'creds'), { recursive: true })
  })

  // The fake terraform records the credential env vars it was spawned with.
  const credEnv = () => {
    try {
      return fs.readFileSync(path.join(root, 'tf', 'creds', '.cred-env'), 'utf-8')
    } catch {
      return null
    }
  }

  it('reports no store and no sessions initially', async () => {
    const res = await request(app).get('/api/cloud/status')
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toEqual({ exists: false, providers: [], unlocked: false, sessions: {} })
  })

  it('rejects a short passphrase on create with 400', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: 'short', credentials: AWS_CREDS })
    expect(res.status).toBe(400)
  })

  it('rejects unknown provider fields with 400', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: PASS, credentials: { aws: { accessKeyId: 'x', bogusField: 'y' } } })
    expect(res.status).toBe(400)
  })

  it('rejects an empty credential payload with 400', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: PASS, credentials: {} })
    expect(res.status).toBe(400)
  })

  it('rejects an invalid GCP service-account JSON with 400', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: PASS, credentials: { gcp: { serviceAccountJson: 'not-json' } } })
    expect(res.status).toBe(400)
  })

  it('creates the encrypted store and never echoes the secret back', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: PASS, credentials: AWS_CREDS })
    expect(res.status).toBe(200)
    expect(res.body.exists).toBe(true)
    expect(res.body.providers).toEqual(['aws'])
    // Creating proves passphrase knowledge: the store is left unlocked so
    // immediate follow-ups (login, test, git ops) work without re-entering it.
    expect(res.body.unlocked).toBe(true)
    // The response must not contain the secret.
    expect(JSON.stringify(res.body)).not.toContain('wJalrXUtnFEMI')

    const raw = fs.readFileSync(storeFile(), 'utf-8')
    // The on-disk store is ciphertext: no plaintext secret or passphrase anywhere.
    expect(raw).not.toContain('wJalrXUtnFEMI')
    expect(raw).not.toContain(PASS)
    const parsed = JSON.parse(raw)
    expect(parsed.v).toBe(1)
    expect(parsed.kdf.name).toBe('scrypt')
    // A .gitignore protects the store dir from accidental commits.
    expect(fs.readFileSync(path.join(process.env.TF_CODE_CRED_DIR, '.gitignore'), 'utf-8')).toContain('*')
  })

  it('rejects a second create with 409', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'create', passphrase: PASS, credentials: AWS_CREDS })
    expect(res.status).toBe(409)
  })

  it('login while locked without a passphrase fails (401)', async () => {
    // create left the store unlocked; lock explicitly to test the locked path.
    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    const res = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
    expect(res.status).toBe(401)
    expect(res.body.error).toContain('locked')
  })

  it('login with the passphrase unlocks and authenticates against AWS via the CLI', async () => {
    const res = await request(app).post('/api/cloud/login').send({ provider: 'aws', passphrase: PASS })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.session.identity).toContain('arn:aws:iam::123456789012:user/test')

    // The fake CLI saw the credentials via env (never argv).
    const log = cliLog('aws.log')
    expect(log).toContain('args: sts get-caller-identity')
    expect(log).toContain('AWS_ACCESS_KEY_ID=AKIAEXAMPLE123')

    const status = await request(app).get('/api/cloud/status')
    expect(status.body.unlocked).toBe(true)
    expect(Object.keys(status.body.sessions)).toEqual(['aws'])
  })

  it('updates a non-secret AWS field while keeping the saved secret', async () => {
    const updated = await request(app).post('/api/cloud/credentials').send({
      action: 'update', passphrase: PASS, credentials: { aws: { region: 'us-east-2' } }
    })
    expect(updated.status).toBe(200)
    expect(updated.body.sessions.aws).toBeUndefined()
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.details.aws).toMatchObject({ accessKeyId: 'AKIAEXAMPLE123', region: 'us-east-2' })
    expect(JSON.stringify(status.body)).not.toContain('wJalrXUtnFEMI')
    const login = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
    expect(login.status).toBe(200)
    expect(cliLog('aws.log')).toContain('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI')
  })

  it('keeps the store unlocked after logout so login needs no passphrase', async () => {
    const logout = await request(app).post('/api/cloud/logout').send({ provider: 'aws' })
    expect(logout.status).toBe(200)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.unlocked).toBe(true)
    expect(status.body.sessions.aws).toBeUndefined()
    const login = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
    expect(login.status).toBe(200)
  })

  it('rejects a login for an unregistered provider with 404', async () => {
    const res = await request(app).post('/api/cloud/login').send({ provider: 'azure' })
    expect(res.status).toBe(404)
  })

  it('registers azure and gcp, then logs in to both via their CLIs', async () => {
    const add = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'update', passphrase: PASS, credentials: { ...AZURE_CREDS, gcp: { serviceAccountJson: SA_JSON, projectId: '' } } })
    expect(add.status).toBe(200)
    expect([...add.body.providers].sort()).toEqual(['aws', 'azure', 'gcp'])
    // update also leaves the store unlocked — the logins below rely on that.
    expect(add.body.unlocked).toBe(true)

    const az = await request(app).post('/api/cloud/login').send({ provider: 'azure' })
    expect(az.status).toBe(200)
    expect(az.body.session.identity).toContain('fake-subscription')
    // az requires the service principal as explicit flags — assert they were passed.
    expect(cliLog('az.log')).toContain('args: login --service-principal --output json --username=cid-1 --password=sec-1 --tenant=ten-1')

    const gcp = await request(app).post('/api/cloud/login').send({ provider: 'gcp' })
    expect(gcp.status).toBe(200)
    expect(gcp.body.session.identity).toContain('sa@demo-project.iam.gserviceaccount.com')
    // The key file persists in the store dir for terraform runs to use.
    const keyFile = path.join(process.env.TF_CODE_CRED_DIR, 'gcp-key.json')
    expect(fs.readFileSync(keyFile, 'utf-8')).toBe(SA_JSON)
  })

  it('injects only session providers into terraform runs', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'version', path: path.join(root, 'tf', 'creds') })
    expect(res.status).toBe(200)
    const envText = credEnv() ?? ''
    expect(envText).toContain('AWS_ACCESS_KEY_ID=AKIAEXAMPLE123')
    expect(envText).toContain('ARM_CLIENT_ID=cid-1')
    expect(envText).toContain('AZURE_CLIENT_SECRET=sec-1')
    expect(envText).toContain(`GOOGLE_APPLICATION_CREDENTIALS=${path.join(process.env.TF_CODE_CRED_DIR, 'gcp-key.json')}`)
    // The key file content is what the provider would read.
    expect(fs.readFileSync(path.join(root, 'tf', 'creds', '.gcp-key-snapshot'), 'utf-8')).toBe(SA_JSON)
  })

  it('logout stops injecting that provider only', async () => {
    const res = await request(app).post('/api/cloud/logout').send({ provider: 'azure' })
    expect(res.status).toBe(200)

    await request(app).post('/api/tf/run').send({ command: 'version', path: path.join(root, 'tf', 'creds') })
    const envText = credEnv() ?? ''
    expect(envText).not.toContain('ARM_CLIENT_ID=cid-1')
    expect(envText).toContain('AWS_ACCESS_KEY_ID=AKIAEXAMPLE123')
  })

  it('lock stops all injection', async () => {
    const res = await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    expect(res.status).toBe(200)
    expect(res.body.unlocked).toBe(false)

    await request(app).post('/api/tf/run').send({ command: 'version', path: path.join(root, 'tf', 'creds') })
    const envText = credEnv() ?? ''
    expect(envText).not.toContain('AKIAEXAMPLE123')
  })

  it('does not restore prior cloud sessions when the store is unlocked', async () => {
    const unlock = await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    expect(unlock.status).toBe(200)
    expect(unlock.body.sessions).toEqual({})
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions).toEqual({})
    await request(app).post('/api/tf/run').send({ command: 'version', path: path.join(root, 'tf', 'creds') })
    expect(credEnv() ?? '').not.toContain('AKIAEXAMPLE123')
    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
  })

  async function gatedAwsLogin(changeWhilePending) {
    const gateDir = fs.mkdtempSync(path.join(base, 'aws-login-gate-'))
    const ready = path.join(gateDir, 'ready')
    const release = path.join(gateDir, 'release')
    const bin = path.join(gateDir, 'aws')
    fs.writeFileSync(bin, `#!/bin/bash\n: > "$FAKE_AWS_READY"\nwhile [ ! -e "$FAKE_AWS_RELEASE" ]; do sleep 0.02; done\nprintf '%s\\n' '{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/test"}'\n`)
    fs.chmodSync(bin, 0o700)
    process.env.CLOUD_AWS_BIN = bin
    process.env.FAKE_AWS_READY = ready
    process.env.FAKE_AWS_RELEASE = release
    const login = request(app).post('/api/cloud/login').send({ provider: 'aws', passphrase: PASS }).then(res => res)
    try {
      await vi.waitFor(() => expect(fs.existsSync(ready)).toBe(true), { timeout: 5000, interval: 20 })
      await changeWhilePending()
      fs.writeFileSync(release, 'release')
      return await login
    } finally {
      fs.writeFileSync(release, 'release')
      await login.catch(() => {})
      delete process.env.CLOUD_AWS_BIN
      delete process.env.FAKE_AWS_READY
      delete process.env.FAKE_AWS_RELEASE
      fs.rmSync(gateDir, { recursive: true, force: true })
    }
  }

  it('does not allow an in-flight login to undo a subsequent lock', async () => {
    const result = await gatedAwsLogin(async () => {
      const lock = await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
      expect(lock.status).toBe(200)
    })
    expect(result.status).toBe(409)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.unlocked).toBe(false)
    expect(status.body.sessions).toEqual({})
  })

  it('keeps a login invalidated even if the store is unlocked again', async () => {
    const result = await gatedAwsLogin(async () => {
      await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
      const unlock = await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
      expect(unlock.status).toBe(200)
    })
    expect(result.status).toBe(409)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.unlocked).toBe(true)
    expect(status.body.sessions).toEqual({})
  })

  it('does not allow an in-flight login to undo a subsequent logout', async () => {
    const result = await gatedAwsLogin(async () => {
      const logout = await request(app).post('/api/cloud/logout').send({ provider: 'aws' })
      expect(logout.status).toBe(200)
    })
    expect(result.status).toBe(409)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.unlocked).toBe(true)
    expect(status.body.sessions.aws).toBeUndefined()
  })

  it('does not accept an in-flight login after its AWS credentials change', async () => {
    const result = await gatedAwsLogin(async () => {
      const update = await request(app).post('/api/cloud/credentials').send({
        action: 'update', passphrase: PASS, credentials: { aws: { region: 'us-test-1' } }
      })
      expect(update.status).toBe(200)
    })
    expect(result.status).toBe(409)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions.aws).toBeUndefined()
  })

  it('preserves an in-flight AWS login when only Git credentials change', async () => {
    const result = await gatedAwsLogin(async () => {
      const update = await request(app).post('/api/cloud/credentials').send({
        action: 'update', passphrase: PASS, credentials: { github: { username: 'dummy-user', token: 'dummy-token' } }
      })
      expect(update.status).toBe(200)
    })
    expect(result.status).toBe(200)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions.aws.identity).toContain('user/test')
    expect(status.body.providers).toContain('github')
    const removeGit = await request(app).post('/api/cloud/credentials').send({
      action: 'update', passphrase: PASS, credentials: {}, removeProviders: ['github']
    })
    expect(removeGit.status).toBe(200)
    expect(removeGit.body.sessions.aws.identity).toContain('user/test')
  })

  it('does not cancel an AWS login when a different provider logs out', async () => {
    const result = await gatedAwsLogin(async () => {
      const logout = await request(app).post('/api/cloud/logout').send({ provider: 'azure' })
      expect(logout.status).toBe(200)
    })
    expect(result.status).toBe(200)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions.aws.identity).toContain('user/test')
  })

  it('keeps the newer session when two logins for one provider overlap', async () => {
    const result = await gatedAwsLogin(async () => {
      // The first login is already running against the gated fake CLI.
      delete process.env.CLOUD_AWS_BIN
      const newer = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
      expect(newer.status).toBe(200)
    })
    expect(result.status).toBe(409)
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions.aws.identity).toContain('user/test')
  })

  it('clears sessions when the unlocked store expires', async () => {
    const originalNow = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(originalNow + 60 * 60_000)
    try {
      const expired = await request(app).get('/api/cloud/status')
      expect(expired.body.unlocked).toBe(false)
      expect(expired.body.sessions).toEqual({})
    } finally {
      clock.mockRestore()
    }
    const unlock = await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    expect(unlock.status).toBe(200)
    expect(unlock.body.sessions).toEqual({})
    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
  })

  it('expires the in-memory store on its timer even without a subsequent request', async () => {
    const nativeTimeout = globalThis.setTimeout
    const ttl = Number(process.env.CRED_UNLOCK_TTL_MS) || 15 * 60_000
    let expire
    const scheduler = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (typeof delay === 'number' && delay >= Math.max(1, ttl - 1000) && delay <= ttl) expire = callback
      return nativeTimeout(callback, delay, ...args)
    })
    try {
      const login = await request(app).post('/api/cloud/login').send({ provider: 'aws', passphrase: PASS })
      expect(login.status).toBe(200)
      expect(typeof expire).toBe('function')
      const beforeExpiry = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(beforeExpiry + ttl + 60_000)
      try { expire() } finally { clock.mockRestore() }
      // The clock is back before expiry: this only locks if the timer cleared it.
      const status = await request(app).get('/api/cloud/status')
      expect(status.body.unlocked).toBe(false)
      const unlock = await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
      expect(unlock.body.sessions).toEqual({})
      await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    } finally {
      scheduler.mockRestore()
    }
  })

  it('login reports a rejected AWS key without echoing the secret', async () => {
    const upd = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'update', passphrase: PASS, credentials: { aws: { accessKeyId: 'AKIABADKEY0000', secretAccessKey: 'badsecretvalue99', sessionToken: '', region: '' } } })
    expect(upd.status).toBe(200)
    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })

    const res = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
    expect(res.status).toBe(401)
    expect(res.body.error).toContain('InvalidClientTokenId')
    expect(JSON.stringify(res.body)).not.toContain('badsecretvalue99')
  })

  it('reports a missing CLI with an install hint', async () => {
    process.env.CLOUD_AWS_BIN = 'definitely-missing-cli-xyz'
    try {
      const res = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
      expect(res.status).toBe(401)
      expect(res.body.error).toContain('aws CLI not found')
    } finally {
      delete process.env.CLOUD_AWS_BIN
    }
  })

  it('update merges and removes providers on the global store', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'update', passphrase: PASS, credentials: {}, removeProviders: ['gcp'] })
    expect(res.status).toBe(200)
    expect([...res.body.providers].sort()).toEqual(['aws', 'azure'])

    // The stored values round-trip through a fresh unlock + run.
    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    await request(app).post('/api/tf/run').send({ command: 'version', path: path.join(root, 'tf', 'creds') })
    const envText = credEnv() ?? ''
    expect(envText).not.toContain('AWS_ACCESS_KEY_ID=AKIABADKEY0000')
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.sessions.aws).toBeUndefined()
  })

  it('removes the last providers locally while keeping an empty encrypted store', async () => {
    const res = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'update', passphrase: PASS, credentials: {}, removeProviders: ['aws', 'azure'] })
    expect(res.status).toBe(200)
    expect(res.body.providers).toEqual([])
    expect(res.body.exists).toBe(true)
  })

  it('change-passphrase re-encrypts and the old passphrase stops working', async () => {
    const bad = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'change-passphrase', oldPassphrase: 'wrong-old-12345', newPassphrase: 'new-passphrase-9' })
    expect(bad.status).toBe(401)

    const ok = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'change-passphrase', oldPassphrase: PASS, newPassphrase: 'new-passphrase-9' })
    expect(ok.status).toBe(200)

    const stale = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'unlock', passphrase: PASS })
    expect(stale.status).toBe(401)
    const fresh = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'unlock', passphrase: 'new-passphrase-9' })
    expect(fresh.status).toBe(200)
  })

  it('delete requires the right passphrase, removes the store and clears sessions', async () => {
    const unrelated = path.join(process.env.TF_CODE_CRED_DIR, 'unrelated.txt')
    fs.writeFileSync(unrelated, 'keep me')
    const bad = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'delete', passphrase: 'wrong-pass-123' })
    expect(bad.status).toBe(401)

    const ok = await request(app)
      .post('/api/cloud/credentials')
      .send({ action: 'delete', passphrase: 'new-passphrase-9' })
    expect(ok.status).toBe(200)
    expect(ok.body.exists).toBe(false)
    expect(fs.existsSync(storeFile())).toBe(false)
    expect(fs.readFileSync(unrelated, 'utf-8')).toBe('keep me')

    const status = await request(app).get('/api/cloud/status')
    expect(status.body).toEqual({ exists: false, providers: [], unlocked: false, sessions: {} })
  })
})

describe('allowed roots (/api/roots)', () => {
  // base is only known after the top-level beforeAll runs, so resolve lazily.
  const extra = () => path.join(base, 'extra')

  it('lists the configured root initially', async () => {
    const res = await request(app).get('/api/roots')
    expect(res.status).toBe(200)
    expect(res.body.roots).toContain(root)
  })

  it('denies a path in an unopened folder with 403', async () => {
    const res = await request(app).get('/api/files').query({ path: extra() })
    expect(res.status).toBe(403)
  })

  it('allows a new directory via POST and serves it afterwards', async () => {
    const res = await request(app).post('/api/roots').send({ path: extra() })
    expect(res.status).toBe(200)
    expect(res.body.roots).toContain(extra())

    const list = await request(app).get('/api/files').query({ path: extra() })
    expect(list.status).toBe(200)
    expect(list.body.map(e => e.name)).toContain('note.txt')

    const content = await request(app)
      .get('/api/file-content')
      .query({ path: path.join(extra(), 'note.txt') })
    expect(content.status).toBe(200)
    expect(content.body.content).toBe('extra repo file\n')
  })

  it('is idempotent for the same directory', async () => {
    const res = await request(app).post('/api/roots').send({ path: extra() })
    expect(res.status).toBe(200)
    expect(res.body.roots.filter(r => r === extra())).toHaveLength(1)
  })

  it('still blocks symlink escapes inside an allowed root', async () => {
    const res = await request(app)
      .get('/api/file-content')
      .query({ path: path.join(extra(), 'link-etc') })
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).not.toContain('hostname')
  })

  it('refuses to delete a runtime-added root with 403', async () => {
    const res = await request(app).delete('/api/files').query({ path: extra() })
    expect(res.status).toBe(403)
    expect(fs.existsSync(extra())).toBe(true)
  })

  it('refuses to rename a runtime-added root with 403', async () => {
    const moved = path.join(root, 'extra-moved')
    const allow = await request(app).post('/api/roots').send({ path: extra() })
    expect(allow.status).toBe(200)
    const res = await request(app).post('/api/rename').send({ from: extra(), to: moved })
    expect(res.status).toBe(403)
    expect(fs.existsSync(extra())).toBe(true)
    expect(fs.existsSync(moved)).toBe(false)
  })

  it('refuses to rename a runtime-added root reached through a symlink with 403', async () => {
    const allow = await request(app).post('/api/roots').send({ path: extra() })
    expect(allow.status).toBe(200)
    const link = path.join(root, 'link-to-extra')
    fs.symlinkSync(extra(), link)
    const moved = path.join(root, 'extra-moved-link')
    const res = await request(app).post('/api/rename').send({ from: link, to: moved })
    expect(res.status).toBe(403)
    // Original root intact, destination absent, roots list unchanged.
    expect(fs.existsSync(extra())).toBe(true)
    expect(fs.existsSync(moved)).toBe(false)
    const roots = await request(app).get('/api/roots')
    expect(roots.body.roots).toContain(extra())
    fs.rmSync(link, { force: true })
    fs.rmSync(moved, { recursive: true, force: true })
  })

  it('refuses to rename a parent containing a nested allowed root with 403', async () => {
    const team = path.join(root, 'team')
    const project = path.join(team, 'project')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'main.tf'), 'resource "null_resource" "x" {}\n')
    const allow = await request(app).post('/api/roots').send({ path: project })
    expect(allow.status).toBe(200)

    const moved = path.join(root, 'team-moved')
    const res = await request(app).post('/api/rename').send({ from: team, to: moved })
    expect(res.status).toBe(403)
    // Original tree and contents intact, destination absent, roots list unchanged.
    expect(fs.existsSync(path.join(project, 'main.tf'))).toBe(true)
    expect(fs.readFileSync(path.join(project, 'main.tf'), 'utf-8')).toContain('null_resource')
    expect(fs.existsSync(moved)).toBe(false)
    const roots = await request(app).get('/api/roots')
    expect(roots.body.roots).toContain(project)

    // Ordinary children inside the nested root can still be renamed.
    fs.writeFileSync(path.join(project, 'child.txt'), 'c\n')
    const childRes = await request(app)
      .post('/api/rename')
      .send({ from: path.join(project, 'child.txt'), to: path.join(project, 'renamed-child.txt') })
    expect(childRes.status).toBe(200)
    expect(fs.existsSync(path.join(project, 'renamed-child.txt'))).toBe(true)

    // A similarly named sibling of the registered root is not protected.
    const backup = path.join(team, 'project-backup')
    fs.mkdirSync(backup)
    fs.writeFileSync(path.join(backup, 'b.txt'), 'b\n')
    const sibRes = await request(app)
      .post('/api/rename')
      .send({ from: backup, to: path.join(root, 'backup-moved') })
    expect(sibRes.status).toBe(200)
    expect(fs.existsSync(path.join(root, 'backup-moved', 'b.txt'))).toBe(true)

    // Cleanup so later suites see a pristine roots list.
    await request(app).delete('/api/roots').query({ path: project })
    fs.rmSync(team, { recursive: true, force: true })
    fs.rmSync(path.join(root, 'backup-moved'), { recursive: true, force: true })
  })

  it('refuses to recursively delete a parent containing a nested allowed root with 403', async () => {
    const team = path.join(root, 'team-del')
    const project = path.join(team, 'project')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'main.tf'), 'x\n')
    const allow = await request(app).post('/api/roots').send({ path: project })
    expect(allow.status).toBe(200)

    const res = await request(app).delete('/api/files').query({ path: team })
    expect(res.status).toBe(403)
    // Original tree and contents intact, roots list unchanged.
    expect(fs.existsSync(path.join(project, 'main.tf'))).toBe(true)
    const roots = await request(app).get('/api/roots')
    expect(roots.body.roots).toContain(project)

    // Ordinary subdirectories inside the nested root can still be deleted.
    fs.mkdirSync(path.join(project, 'scratch'), { recursive: true })
    fs.writeFileSync(path.join(project, 'scratch', 'f.txt'), 's\n')
    const delRes = await request(app).delete('/api/files').query({ path: path.join(project, 'scratch') })
    expect(delRes.status).toBe(200)
    expect(fs.existsSync(path.join(project, 'scratch'))).toBe(false)

    // Cleanup so later suites see a pristine roots list.
    await request(app).delete('/api/roots').query({ path: project })
    fs.rmSync(team, { recursive: true, force: true })
  })

  it('refuses to rename a parent containing a nested root named "..project" with 403', async () => {
    const team = path.join(root, 'dd-rename')
    const project = path.join(team, '..project')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'main.tf'), 'x\n')
    const allow = await request(app).post('/api/roots').send({ path: project })
    expect(allow.status).toBe(200)

    const moved = path.join(root, 'dd-rename-moved')
    const res = await request(app).post('/api/rename').send({ from: team, to: moved })
    expect(res.status).toBe(403)
    // Original tree and contents intact, destination absent.
    expect(fs.existsSync(path.join(project, 'main.tf'))).toBe(true)
    expect(fs.readFileSync(path.join(project, 'main.tf'), 'utf-8')).toContain('x')
    expect(fs.existsSync(moved)).toBe(false)
    // /api/roots still lists the registered root.
    const roots = await request(app).get('/api/roots')
    expect(roots.body.roots).toContain(project)

    // Ordinary siblings can still be renamed...
    const sib = path.join(team, 'plain-sib')
    fs.mkdirSync(sib)
    fs.writeFileSync(path.join(sib, 's.txt'), 's\n')
    const sibRes = await request(app)
      .post('/api/rename')
      .send({ from: sib, to: path.join(root, 'dd-plain-moved') })
    expect(sibRes.status).toBe(200)

    // ...and deleted.
    const delSib = path.join(team, 'plain-del')
    fs.mkdirSync(delSib)
    const delRes = await request(app).delete('/api/files').query({ path: delSib })
    expect(delRes.status).toBe(200)

    // Paths outside allowed roots remain blocked.
    const outRes = await request(app)
      .post('/api/rename')
      .send({ from: path.join(base, 'outside.txt'), to: path.join(root, 'stolen-dd.txt') })
    expect(outRes.status).toBe(403)

    // Cleanup so later suites see a pristine roots list.
    await request(app).delete('/api/roots').query({ path: project })
    fs.rmSync(team, { recursive: true, force: true })
    fs.rmSync(path.join(root, 'dd-plain-moved'), { recursive: true, force: true })
  })

  it('refuses to recursively delete a parent containing a nested root named "..project" with 403', async () => {
    const team = path.join(root, 'dd-delete')
    const project = path.join(team, '..project')
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(path.join(project, 'main.tf'), 'x\n')
    const allow = await request(app).post('/api/roots').send({ path: project })
    expect(allow.status).toBe(200)

    const res = await request(app).delete('/api/files').query({ path: team })
    expect(res.status).toBe(403)
    // Contents intact, roots list unchanged.
    expect(fs.existsSync(path.join(project, 'main.tf'))).toBe(true)
    const roots = await request(app).get('/api/roots')
    expect(roots.body.roots).toContain(project)

    // Ordinary subdirectories inside the nested root can still be deleted.
    fs.mkdirSync(path.join(project, 'scratch'), { recursive: true })
    fs.writeFileSync(path.join(project, 'scratch', 'f.txt'), 's\n')
    const delRes = await request(app).delete('/api/files').query({ path: path.join(project, 'scratch') })
    expect(delRes.status).toBe(200)

    // Cleanup so later suites see a pristine roots list.
    await request(app).delete('/api/roots').query({ path: project })
    fs.rmSync(team, { recursive: true, force: true })
  })

  it('rejects a missing directory with 404', async () => {
    const res = await request(app).post('/api/roots').send({ path: path.join(base, 'nope') })
    expect(res.status).toBe(404)
  })

  it('rejects a file (not a directory) with 400', async () => {
    const res = await request(app).post('/api/roots').send({ path: path.join(base, 'outside.txt') })
    expect(res.status).toBe(400)
  })

  it('rejects a missing body path with 400', async () => {
    const res = await request(app).post('/api/roots').send({})
    expect(res.status).toBe(400)
  })
})

describe('DELETE /api/roots (remove runtime-added root)', () => {
  let removable = ''

  beforeAll(() => {
    removable = path.join(base, 'removable')
    fs.mkdirSync(removable)
    fs.writeFileSync(path.join(removable, 'inside.txt'), 'in removable\n')
  })

  it('lists runtime-added roots in removableRoots but not the default', async () => {
    await request(app).post('/api/roots').send({ path: removable })
    const res = await request(app).get('/api/roots')
    expect(res.status).toBe(200)
    expect(res.body.roots).toContain(removable)
    expect(res.body.removableRoots ?? []).toContain(removable)
    // The default (BASE_DIR) root is never removable.
    expect(res.body.removableRoots ?? []).not.toContain(root)
  })

  it('removes a runtime-added root and denies access afterwards', async () => {
    await request(app).post('/api/roots').send({ path: removable }) // ensure added
    const del = await request(app).delete('/api/roots').query({ path: removable })
    expect(del.status).toBe(200)
    expect(del.body.roots).not.toContain(removable)
    expect(del.body.removableRoots ?? []).not.toContain(removable)

    // Access is denied again after removal.
    const list = await request(app).get('/api/files').query({ path: removable })
    expect(list.status).toBe(403)
  })

  it('refuses to remove the default root with 400', async () => {
    const res = await request(app).delete('/api/roots').query({ path: root })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('runtime-added')
  })

  it('refuses to remove a directory that is not an allowed root with 400', async () => {
    const res = await request(app).delete('/api/roots').query({ path: path.join(root, 'sub') })
    expect(res.status).toBe(400)
  })

  it('rejects a missing path param with 400', async () => {
    const res = await request(app).delete('/api/roots')
    expect(res.status).toBe(400)
  })

  it('returns 404 for a non-existent root path', async () => {
    const res = await request(app).delete('/api/roots').query({ path: path.join(base, 'does-not-exist-xyz') })
    expect(res.status).toBe(404)
  })
})

describe('tfenv disabled (TFENV_DISABLE=1)', () => {
  it('reports tfenv unavailable and empty version info', async () => {
    const res = await request(app).get('/api/tf/versions').query({ path: root })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ tfenvAvailable: false, installed: [], active: null })
  })

  it('refuses to pin a version while disabled', async () => {
    const res = await request(app).post('/api/tf/version').send({ path: root, version: '1.5.0' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('tfenv is not available')
  })
})

describe('tfenv integration', () => {
  // Fake tfenv bin dir (TFENV_BIN): a `tfenv` script emulating list /
  // version-name / install, and a `terraform` shim that reports which
  // .terraform-version it resolved from cwd — mirroring the real mechanism.
  let versionsFile = ''
  let globalFile = ''
  let workDir = ''

  beforeAll(() => {
    const binDir = path.join(base, 'tfenv-bin')
    fs.mkdirSync(binDir)
    versionsFile = path.join(base, 'fake-tfenv-versions.txt')
    globalFile = path.join(base, 'fake-tfenv-global.txt')
    fs.writeFileSync(versionsFile, '1.5.0\n1.9.8\n')
    fs.writeFileSync(globalFile, '1.5.0\n')

    const tfenvScript = `#!/bin/bash
case "$1" in
  list)
    cat "${versionsFile}" 2>/dev/null || true
    exit 0
    ;;
  version-name)
    d="$PWD"
    while [ -n "$d" ] && [ "$d" != "/" ]; do
      if [ -f "$d/.terraform-version" ]; then
        sed -e 's/#.*$//' -e 's/[[:space:]]*$//' -e '/^[[:space:]]*$/d' "$d/.terraform-version" | tr -d '\\r' | head -n 1
        exit 0
      fi
      d=$(dirname "$d")
    done
    cat "${globalFile}" 2>/dev/null || true
    exit 0
    ;;
  install)
    v="$2"
    echo "Installing fake terraform \${v}..." >&2
    if ! grep -qx '$v' "${versionsFile}" 2>/dev/null; then
      echo "$v" >> "${versionsFile}"
    fi
    exit 0
    ;;
esac
exit 2
`

    const tfShim = `#!/bin/bash
active=""
d="$PWD"
while [ -n "$d" ] && [ "$d" != "/" ]; do
  if [ -f "$d/.terraform-version" ]; then active=$(head -n1 "$d/.terraform-version"); break; fi
  d=$(dirname "$d")
done
[ -z "$active" ] && active="$(cat "${globalFile}" 2>/dev/null)"
case "$1" in
  fmt) exit 0 ;;
  validate) printf '{"format_version":"1.0","valid":true,"error_count":0,"warning_count":0,"diagnostics":[]}\\n' ;;
  plan) echo "FAKE-TF active: \${active}"; echo 'Plan: 1 to add, 0 to change, 0 to destroy.'; exit 0 ;;
esac
exit 2
`

    fs.writeFileSync(path.join(binDir, 'tfenv'), tfenvScript)
    fs.chmodSync(path.join(binDir, 'tfenv'), 0o755)
    fs.writeFileSync(path.join(binDir, 'terraform'), tfShim)
    fs.chmodSync(path.join(binDir, 'terraform'), 0o755)

    process.env.TFENV_DISABLE = ''
    process.env.TFENV_BIN = binDir

    workDir = path.join(root, 'tfenv-work')
    fs.mkdirSync(workDir)
  })

  afterAll(() => {
    delete process.env.TFENV_BIN
    process.env.TFENV_DISABLE = '1'
  })

  it('lists installed versions and the active default', async () => {
    const res = await request(app).get('/api/tf/versions').query({ path: workDir })
    expect(res.status).toBe(200)
    expect(res.body.tfenvAvailable).toBe(true)
    expect(res.body.installed).toEqual(['1.5.0', '1.9.8'])
    // No .terraform-version in workDir yet → global default applies.
    expect(res.body.active).toBe('1.5.0')
  })

  it('pins a version for a directory via .terraform-version', async () => {
    const res = await request(app).post('/api/tf/version').send({ path: workDir, version: '1.9.8' })
    expect(res.status).toBe(200)
    expect(res.body.version).toBe('1.9.8')
    expect(fs.readFileSync(path.join(workDir, '.terraform-version'), 'utf-8')).toBe('1.9.8\n')

    const after = await request(app).get('/api/tf/versions').query({ path: workDir })
    expect(after.body.active).toBe('1.9.8')
  })

  it('rejects an invalid version format with 400', async () => {
    for (const bad of ['abc', '1.5.0; rm -rf /', 'latest']) {
      const res = await request(app).post('/api/tf/version').send({ path: workDir, version: bad })
      expect(res.status).toBe(400)
    }
  })

  it('rejects a not-installed version with 400', async () => {
    const res = await request(app).post('/api/tf/version').send({ path: workDir, version: '2.0.0' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('not installed')
  })

  it('installs a new version via tfenv install and then allows pinning it', async () => {
    const res = await request(app).post('/api/tf/install').send({ version: '1.10.0' })
    expect(res.status).toBe(200)
    expect(res.body.exitCode).toBe(0)

    const list = await request(app).get('/api/tf/versions').query({ path: workDir })
    expect(list.body.installed).toContain('1.10.0')

    const pin = await request(app).post('/api/tf/version').send({ path: workDir, version: '1.10.0' })
    expect(pin.status).toBe(200)
  })

  it('rejects an invalid install version with 400', async () => {
    const res = await request(app).post('/api/tf/install').send({ version: 'not-a-version' })
    expect(res.status).toBe(400)
  })

  it('runs terraform through the pinned version (shim resolution)', async () => {
    const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: workDir })
    expect(res.status).toBe(200)
    expect(res.body.output).toContain('FAKE-TF active: 1.10.0')
  })

  it('denies pinning outside the allowed roots with 403', async () => {
    const res = await request(app).post('/api/tf/version').send({ path: '/etc', version: '1.5.0' })
    expect(res.status).toBe(403)
  })
})

describe('git operations', () => {
  let repo = '' // status + diff fixture (fake .git with canned outputs)
  let commitRepo = ''
  let cleanRepo = ''
  let filesRepo = ''

  beforeAll(() => {
    const mkRepo = (name, opts = {}) => {
      const dir = path.join(root, name)
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      if (opts.status !== undefined) {
        fs.writeFileSync(path.join(dir, '.git', 'status-fixture'), opts.status)
      }
      for (const [rel, content] of Object.entries(opts.heads ?? {})) {
        const f = path.join(dir, '.git', 'heads', rel)
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, content)
      }
      for (const [rel, content] of Object.entries(opts.files ?? {})) {
        const f = path.join(dir, rel)
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, content)
      }
      if (opts.noopAdd) fs.writeFileSync(path.join(dir, '.git', 'noop-add'), '')
      return dir
    }

    // Porcelain -z fixture: worktree-modified, untracked file, staged rename
    // (new\0old record), staged deletion, collapsed untracked directory.
    repo = mkRepo('gitrepo', {
      status: ' M hello.txt\0?? newfile.txt\0R  renamed.txt\0oldname.txt\0D  deleted.txt\0?? sub/\0',
      heads: {
        'hello.txt': 'hello world\n',
        'deleted.txt': 'gone now\n',
        'bin.dat': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
      },
      files: {
        'hello.txt': 'hello world changed\n',
        'newfile.txt': 'brand new\n',
      },
    })

    commitRepo = mkRepo('gitcommit', { files: { 'a.txt': 'one\n' } })
    cleanRepo = mkRepo('gitclean', { noopAdd: true, files: { 'c.txt': 'x\n' } })
    filesRepo = mkRepo('gitfiles', { files: { 'keep.txt': 'k\n', 'skip.txt': 's\n' } })
  })

  describe('GET /api/git/status', () => {
    it('reports isRepo:false for a non-repository directory', async () => {
      const res = await request(app).get('/api/git/status').query({ path: root })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ isRepo: false, entries: [] })
    })

    it('parses porcelain -z records including renames', async () => {
      const res = await request(app).get('/api/git/status').query({ path: repo })
      expect(res.status).toBe(200)
      expect(res.body.isRepo).toBe(true)
      expect(res.body.entries).toEqual([
        { index: ' ', worktree: 'M', path: 'hello.txt' },
        { index: '?', worktree: '?', path: 'newfile.txt' },
        { index: 'R', worktree: ' ', path: 'renamed.txt', origPath: 'oldname.txt' },
        { index: 'D', worktree: ' ', path: 'deleted.txt' },
        { index: '?', worktree: '?', path: 'sub/' },
      ])
    })

    it('rejects a missing path param with 400', async () => {
      const res = await request(app).get('/api/git/status')
      expect(res.status).toBe(400)
    })

    it('denies paths outside the root with 403', async () => {
      const res = await request(app).get('/api/git/status').query({ path: '/etc' })
      expect(res.status).toBe(403)
    })

    it('returns 404 for a missing directory', async () => {
      const res = await request(app).get('/api/git/status').query({ path: path.join(root, 'nope') })
      expect(res.status).toBe(404)
    })
  })

  describe('GET /api/git/diff', () => {
    it('returns HEAD and worktree content for a modified file', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo, file: 'hello.txt' })
      expect(res.status).toBe(200)
      expect(res.body.oldContent).toBe('hello world\n')
      expect(res.body.newContent).toBe('hello world changed\n')
      expect(res.body.untracked).toBe(false)
    })

    it('marks untracked files with empty old content', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo, file: 'newfile.txt' })
      expect(res.status).toBe(200)
      expect(res.body.untracked).toBe(true)
      expect(res.body.oldContent).toBe('')
      expect(res.body.newContent).toBe('brand new\n')
    })

    it('returns empty worktree content for a deleted file', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo, file: 'deleted.txt' })
      expect(res.status).toBe(200)
      expect(res.body.untracked).toBe(false)
      expect(res.body.oldContent).toBe('gone now\n')
      expect(res.body.newContent).toBe('')
    })

    it('returns 404 for a file in neither HEAD nor worktree', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo, file: 'ghost.txt' })
      expect(res.status).toBe(404)
    })

    it('returns 415 for a binary file at HEAD', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo, file: 'bin.dat' })
      expect(res.status).toBe(415)
    })

    it('denies files that escape the allowed root with 403', async () => {
      const res = await request(app)
        .get('/api/git/diff')
        .query({ path: repo, file: '../../outside.txt' })
      expect(res.status).toBe(403)
    })

    it('returns 400 for a directory that is not a repository', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: root, file: 'hello.txt' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('not inside a git repository')
    })

    it('rejects a missing file param with 400', async () => {
      const res = await request(app).get('/api/git/diff').query({ path: repo })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/commit', () => {
    it('stages everything and commits, returning the short hash', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: commitRepo, message: 'first change' })
      expect(res.status).toBe(200)
      expect(res.body.committed).toBe(true)
      expect(res.body.hash).toBe('abc1234')
      expect(fs.readFileSync(path.join(commitRepo, '.git', 'last-commit-msg'), 'utf-8')).toBe('first change\n')
      const addLog = fs.readFileSync(path.join(commitRepo, '.git', 'add-log'), 'utf-8')
      expect(addLog).toContain('add -A')
    })

    it('reports nothing to commit when the tree is clean', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: cleanRepo, message: 'noop' })
      expect(res.status).toBe(200)
      expect(res.body.committed).toBe(false)
      expect(fs.existsSync(path.join(cleanRepo, '.git', 'last-commit-msg'))).toBe(false)
    })

    it('stages only the listed files when provided', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: filesRepo, message: 'partial', files: ['keep.txt'] })
      expect(res.status).toBe(200)
      expect(res.body.committed).toBe(true)
      const addLog = fs.readFileSync(path.join(filesRepo, '.git', 'add-log'), 'utf-8')
      expect(addLog.trim()).toBe('add -- :(literal)keep.txt')
    })

    it('rejects an empty message with 400', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: commitRepo, message: '   ' })
      expect(res.status).toBe(400)
    })

    it('rejects a missing path with 400', async () => {
      const res = await request(app).post('/api/git/commit').send({ message: 'x' })
      expect(res.status).toBe(400)
    })

    it('rejects a NUL byte in the message with 400', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: commitRepo, message: 'bad\u0000msg' })
      expect(res.status).toBe(400)
    })

    it('denies file lists that escape the allowed root with 403', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: filesRepo, message: 'x', files: ['../../outside.txt'] })
      expect(res.status).toBe(403)
    })

    it('rejects an empty files list with 400', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: filesRepo, message: 'x', files: [] })
      expect(res.status).toBe(400)
    })

    it('fails with 400 outside a repository', async () => {
      const res = await request(app)
        .post('/api/git/commit')
        .send({ path: root, message: 'x' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('git add failed')
    })
  })
})

describe('git history (log + commit-diff)', () => {
  let histRepo = ''
  const HASH_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
  const SHORT_A = 'a1b2c3d'

  beforeAll(() => {
    histRepo = path.join(root, 'histrepo')
    fs.mkdirSync(path.join(histRepo, '.git'), { recursive: true })
    // List-mode log fixture: NUL-separated fields per record, newline records.
    fs.writeFileSync(
      path.join(histRepo, '.git', 'log-fixture'),
      `${HASH_A}\u0000${SHORT_A}\u0000Alice\u0000alice@example.com\u00002026-10-01T10:00:00Z\u0000Add feature\n` +
        `b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3\u0000b2c3d4e\u0000Bob\u0000bob@example.com\u00002026-10-02T11:30:00Z\u0000Fix bug\n`,
    )
    // Metadata-mode fixture (single record, short hash first) for HASH_A.
    fs.writeFileSync(
      path.join(histRepo, '.git', 'commit-meta'),
      `${SHORT_A}\u0000Alice\u0000alice@example.com\u00002026-10-01T10:00:00Z\u0000Add feature\n`,
    )
    // Changed files for HASH_A (tab-separated name-status, no header).
    fs.writeFileSync(
      path.join(histRepo, '.git', 'name-status'),
      `M\tsrc/app.js\nA\tnewfile.txt\nD\toldfile.txt\nR100\toldname.py\trenamed.py\n`,
    )
    // Commit blobs keyed by "<ref>" with "/" -> "_" (mirrors the fake git script).
    const blob = (ref, content) => {
      const f = path.join(histRepo, '.git', 'blobs', ref.replace(/\//g, '_'))
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, content)
    }
    blob(`${HASH_A}:src/app.js`, 'console.log("new")\n')
    blob(`${HASH_A}^:src/app.js`, 'console.log("old")\n')
    blob(`${HASH_A}:newfile.txt`, 'brand new\n')
    blob(`${HASH_A}^:oldfile.txt`, 'gone now\n')
    blob(`${HASH_A}:renamed.py`, 'print("renamed")\n')
    blob(`${HASH_A}^:oldname.py`, 'print("old name")\n')
  })

  describe('GET /api/git/log', () => {
    it('returns isRepo:false for a non-repository directory', async () => {
      const res = await request(app).get('/api/git/log').query({ path: root })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ isRepo: false, commits: [] })
    })

    it('parses NUL-separated commit records', async () => {
      const res = await request(app).get('/api/git/log').query({ path: histRepo })
      expect(res.status).toBe(200)
      expect(res.body.isRepo).toBe(true)
      expect(res.body.commits).toEqual([
        { hash: HASH_A, short: SHORT_A, author: 'Alice', email: 'alice@example.com', date: '2026-10-01T10:00:00Z', subject: 'Add feature' },
        { hash: 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3', short: 'b2c3d4e', author: 'Bob', email: 'bob@example.com', date: '2026-10-02T11:30:00Z', subject: 'Fix bug' },
      ])
    })

    it('returns an empty list for a repo with no history', async () => {
      const dir = path.join(root, 'hist-empty')
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      const res = await request(app).get('/api/git/log').query({ path: dir })
      expect(res.status).toBe(200)
      expect(res.body.isRepo).toBe(true)
      expect(res.body.commits).toEqual([])
    })

    it('rejects a missing path param with 400', async () => {
      const res = await request(app).get('/api/git/log')
      expect(res.status).toBe(400)
    })

    it('denies paths outside the root with 403', async () => {
      const res = await request(app).get('/api/git/log').query({ path: '/etc' })
      expect(res.status).toBe(403)
    })

    it('returns 400 for a file (not a directory)', async () => {
      const res = await request(app).get('/api/git/log').query({ path: path.join(root, 'hello.txt') })
      expect(res.status).toBe(400)
    })
  })

  describe('GET /api/git/commit-diff', () => {
    it('returns per-file old/new content for a commit', async () => {
      const res = await request(app).get('/api/git/commit-diff').query({ path: histRepo, hash: HASH_A })
      expect(res.status).toBe(200)
      expect(res.body.hash).toBe(HASH_A)
      expect(res.body.short).toBe(SHORT_A)
      expect(res.body.author).toBe('Alice')
      expect(res.body.email).toBe('alice@example.com')
      expect(res.body.date).toBe('2026-10-01T10:00:00Z')
      expect(res.body.subject).toBe('Add feature')
      expect(res.body.truncated).toBe(false)
      const byPath = Object.fromEntries(res.body.files.map(f => [f.path, f]))
      expect(byPath['src/app.js']).toEqual({ path: 'src/app.js', status: 'M', oldContent: 'console.log("old")\n', newContent: 'console.log("new")\n' })
      expect(byPath['newfile.txt']).toEqual({ path: 'newfile.txt', status: 'A', oldContent: '', newContent: 'brand new\n' })
      expect(byPath['oldfile.txt']).toEqual({ path: 'oldfile.txt', status: 'D', oldContent: 'gone now\n', newContent: '' })
      expect(byPath['renamed.py']).toEqual({ path: 'renamed.py', status: 'R', oldContent: 'print("old name")\n', newContent: 'print("renamed")\n' })
    })

    it('rejects an invalid hash with 400', async () => {
      const res = await request(app).get('/api/git/commit-diff').query({ path: histRepo, hash: 'nothex!' })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('Invalid commit hash')
    })

    it('returns 400 for a non-repository directory', async () => {
      const res = await request(app).get('/api/git/commit-diff').query({ path: root, hash: HASH_A })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('not inside a git repository')
    })

    it('returns 404 when the commit is not found', async () => {
      const dir = path.join(root, 'hist-missing')
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.git', 'commit-missing'), '')
      const res = await request(app).get('/api/git/commit-diff').query({ path: dir, hash: HASH_A })
      expect(res.status).toBe(404)
      expect(res.body.error).toContain('Commit not found')
    })

    it('rejects a missing path param with 400', async () => {
      const res = await request(app).get('/api/git/commit-diff').query({ hash: HASH_A })
      expect(res.status).toBe(400)
    })
  })
})

describe('git branch/remote/sync operations', () => {
  let branchRepo = ''
  let remoteRepo = ''
  let mergeOk = ''
  let mergeConflict = ''
  let rebaseOk = ''
  let rebaseConflict = ''
  let pushFail = ''
  let detachedPush = '' // repo with no .git/current-branch (detached HEAD)
  let pullConflict = ''
  let alreadyRepo = ''
  let initTarget = '' // non-repo dir (no .git) for the git init test

  beforeAll(() => {
    const mk = (name, opts = {}) => {
      const dir = path.join(root, name)
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      if (opts.currentBranch !== undefined) {
        fs.writeFileSync(path.join(dir, '.git', 'current-branch'), `${opts.currentBranch}\n`)
      }
      if (opts.branchesList !== undefined) {
        fs.writeFileSync(path.join(dir, '.git', 'branches-list'), opts.branchesList)
      }
      if (opts.remotes !== undefined) {
        fs.writeFileSync(path.join(dir, '.git', 'remotes-fixture'), opts.remotes)
      }
      for (const marker of opts.markers ?? []) {
        fs.writeFileSync(path.join(dir, '.git', marker), '')
      }
      return dir
    }

    branchRepo = mk('branchrepo', { currentBranch: 'main', branchesList: 'main\nfeature-x\ndev\n' })
    remoteRepo = mk('remoterepo', {
      remotes:
        'origin\thttps://github.com/owner/repo.git (fetch)\n' +
        'origin\thttps://github.com/owner/repo.git (push)\n' +
        'upstream\tgit@gitlab.com:group/proj.git (fetch)\n',
    })
    mergeOk = mk('mergeok', { currentBranch: 'main', branchesList: 'main\nfeature-x\n' })
    mergeConflict = mk('mergeconflict', { markers: ['merge-conflict'] })
    rebaseOk = mk('rebaseok', { currentBranch: 'main', branchesList: 'main\ndev\n' })
    rebaseConflict = mk('rebaseconflict', { markers: ['rebase-conflict'] })
    pushFail = mk('pushfail', { markers: ['push-fail'] })
    detachedPush = mk('detachedpush')
    pullConflict = mk('pullconflict', { markers: ['pull-conflict'] })
    alreadyRepo = mk('alreadyrepo')

    initTarget = path.join(root, 'init-target')
    fs.mkdirSync(initTarget) // no .git -> not a repository yet
  })

  describe('GET /api/git/branches', () => {
    it('returns the current branch and the local branch list', async () => {
      const res = await request(app).get('/api/git/branches').query({ path: branchRepo })
      expect(res.status).toBe(200)
      expect(res.body.isRepo).toBe(true)
      expect(res.body.current).toBe('main')
      expect(res.body.branches).toEqual(['main', 'feature-x', 'dev'])
    })

    it('reports isRepo:false for a non-repository directory', async () => {
      const res = await request(app).get('/api/git/branches').query({ path: initTarget })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ isRepo: false, current: null, branches: [] })
    })

    it('denies paths outside the root with 403', async () => {
      const res = await request(app).get('/api/git/branches').query({ path: '/etc' })
      expect(res.status).toBe(403)
    })
  })

  describe('GET /api/git/remotes', () => {
    it('lists remotes with platform detection and derived web URLs', async () => {
      const res = await request(app).get('/api/git/remotes').query({ path: remoteRepo })
      expect(res.status).toBe(200)
      expect(res.body.isRepo).toBe(true)
      expect(res.body.remotes.map(r => r.name)).toEqual(['origin', 'upstream'])

      const origin = res.body.remotes.find(r => r.name === 'origin')
      expect(origin.url).toBe('https://github.com/owner/repo.git')
      expect(origin.platform).toBe('github')
      expect(origin.webUrl).toBe('https://github.com/owner/repo')

      const upstream = res.body.remotes.find(r => r.name === 'upstream')
      expect(upstream.url).toBe('git@gitlab.com:group/proj.git')
      expect(upstream.platform).toBe('gitlab')
      expect(upstream.webUrl).toBe('https://gitlab.com/group/proj')
    })

    it('returns an empty list for a repo with no remotes', async () => {
      const res = await request(app).get('/api/git/remotes').query({ path: branchRepo })
      expect(res.status).toBe(200)
      expect(res.body.remotes).toEqual([])
    })

    it('reports isRepo:false for a non-repository directory', async () => {
      const res = await request(app).get('/api/git/remotes').query({ path: initTarget })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ isRepo: false, remotes: [] })
    })
  })

  describe('POST /api/git/branch', () => {
    it('creates a branch without switching (git branch)', async () => {
      const res = await request(app).post('/api/git/branch').send({ path: branchRepo, name: 'hotfix-1' })
      expect(res.status).toBe(200)
      expect(res.body.created).toBe('hotfix-1')
      expect(res.body.switched).toBe(false)
      const log = fs.readFileSync(path.join(branchRepo, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('branch hotfix-1')
    })

    it('creates and switches when switch:true (git checkout -b)', async () => {
      const res = await request(app)
        .post('/api/git/branch')
        .send({ path: branchRepo, name: 'feature/y', switch: true })
      expect(res.status).toBe(200)
      expect(res.body.switched).toBe(true)
      const log = fs.readFileSync(path.join(branchRepo, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('checkout -b feature/y')
    })

    it('rejects invalid branch names with 400', async () => {
      for (const bad of ['-evil', 'a..b', 'x.lock', 'has space', '', 'a/b/']) {
        const res = await request(app).post('/api/git/branch').send({ path: branchRepo, name: bad })
        expect(res.status).toBe(400)
      }
    })

    it('rejects a missing name with 400', async () => {
      const res = await request(app).post('/api/git/branch').send({ path: branchRepo })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/checkout', () => {
    it('switches to an existing branch', async () => {
      const res = await request(app).post('/api/git/checkout').send({ path: branchRepo, ref: 'feature-x' })
      expect(res.status).toBe(200)
      expect(res.body.checkedOut).toBe('feature-x')
      const log = fs.readFileSync(path.join(branchRepo, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('checkout feature-x')
    })

    it('rejects an invalid ref with 400', async () => {
      const res = await request(app).post('/api/git/checkout').send({ path: branchRepo, ref: '-force' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/merge', () => {
    it('merges a branch into the current one', async () => {
      const res = await request(app).post('/api/git/merge').send({ path: mergeOk, branch: 'feature-x' })
      expect(res.status).toBe(200)
      expect(res.body.merged).toBe(true)
      expect(res.body.conflicted).toBe(false)
      expect(res.body.output).toContain('Merge made by')
    })

    it('reports a conflicted merge with the conflict output', async () => {
      const res = await request(app).post('/api/git/merge').send({ path: mergeConflict, branch: 'feature-x' })
      expect(res.status).toBe(200)
      expect(res.body.merged).toBe(false)
      expect(res.body.conflicted).toBe(true)
      expect(res.body.output).toContain('CONFLICT')
    })

    it('rejects an invalid (option-like) branch with 400', async () => {
      const res = await request(app).post('/api/git/merge').send({ path: mergeOk, branch: '--all' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/rebase', () => {
    it('rebases the current branch onto another', async () => {
      const res = await request(app).post('/api/git/rebase').send({ path: rebaseOk, branch: 'dev' })
      expect(res.status).toBe(200)
      expect(res.body.rebased).toBe(true)
      expect(res.body.output).toContain('Successfully rebased')
    })

    it('reports a conflicted rebase', async () => {
      const res = await request(app).post('/api/git/rebase').send({ path: rebaseConflict, branch: 'dev' })
      expect(res.status).toBe(200)
      expect(res.body.rebased).toBe(false)
      expect(res.body.conflicted).toBe(true)
      expect(res.body.output).toContain('CONFLICT')
    })

    it('rejects an invalid branch with 400', async () => {
      const res = await request(app).post('/api/git/rebase').send({ path: rebaseOk, branch: 'x..y' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/rebase-step', () => {
    it('runs abort/continue/skip and records each op', async () => {
      for (const action of ['abort', 'continue', 'skip']) {
        const res = await request(app).post('/api/git/rebase-step').send({ path: rebaseConflict, action })
        expect(res.status).toBe(200)
        expect(res.body.action).toBe(action)
      }
      const log = fs.readFileSync(path.join(rebaseConflict, '.git', 'op-log'), 'utf-8')
      for (const a of ['rebase --abort', 'rebase --continue', 'rebase --skip']) {
        expect(log.split('\n')).toContain(a)
      }
    })

    it('rejects an unknown action with 400', async () => {
      const res = await request(app).post('/api/git/rebase-step').send({ path: rebaseConflict, action: 'bogus' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/init', () => {
    it('initializes a non-repo folder and adds an origin remote', async () => {
      const res = await request(app)
        .post('/api/git/init')
        .send({ path: initTarget, remoteUrl: 'https://github.com/owner/new-repo.git', branch: 'main' })
      expect(res.status).toBe(200)
      expect(res.body.initialized).toBe(true)
      expect(res.body.remoteAdded).toBe(true)
      // .git now exists and the fake git recorded the origin url.
      expect(fs.existsSync(path.join(initTarget, '.git'))).toBe(true)
      const originUrl = fs.readFileSync(path.join(initTarget, '.git', 'origin-url'), 'utf-8').trim()
      expect(originUrl).toBe('https://github.com/owner/new-repo.git')
    })

    it('refuses to re-initialize an existing repository with 409', async () => {
      const res = await request(app).post('/api/git/init').send({ path: alreadyRepo })
      expect(res.status).toBe(409)
      expect(res.body.initialized).toBe(false)
    })

    it('rejects invalid remote URLs with 400', async () => {
      for (const bad of ['ftp://x/y', 'https://a b/c', 'rm -rf /', 'http://ok.com/x; rm -rf /']) {
        const res = await request(app).post('/api/git/init').send({ path: initTarget, remoteUrl: bad })
        expect(res.status).toBe(400)
      }
    })

    it('rejects an invalid branch name with 400', async () => {
      const res = await request(app).post('/api/git/init').send({ path: initTarget, branch: '-bad' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/push', () => {
    it('pushes the current branch to origin with -u (explicit refspec)', async () => {
      const res = await request(app).post('/api/git/push').send({ path: mergeOk })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      // Regression: `git push -u origin` without a refspec fails on branches
      // with no upstream ("no upstream branch") — the current branch must be
      // passed explicitly so new branches push and track in one step.
      const log = fs.readFileSync(path.join(mergeOk, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('push -u origin main')
      expect(res.body.branch).toBe('main')
    })

    it('passes an explicit branch through unchanged', async () => {
      const res = await request(app).post('/api/git/push').send({ path: mergeOk, branch: 'feature-x' })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      expect(res.body.branch).toBe('feature-x')
      const log = fs.readFileSync(path.join(mergeOk, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('push -u origin feature-x')
    })

    it('falls back to a plain push from detached HEAD (no branch name)', async () => {
      const res = await request(app).post('/api/git/push').send({ path: detachedPush })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      const log = fs.readFileSync(path.join(detachedPush, '.git', 'op-log'), 'utf-8')
      expect(log.split('\n')).toContain('push -u origin')
    })

    it('reports an auth failure with success:false and the git output', async () => {
      const res = await request(app).post('/api/git/push').send({ path: pushFail })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(false)
      expect(res.body.output).toContain('could not read Username')
    })

    it('rejects an invalid branch with 400', async () => {
      const res = await request(app).post('/api/git/push').send({ path: mergeOk, branch: 'a..b' })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/git/pull', () => {
    it('pulls from origin (up to date)', async () => {
      const res = await request(app).post('/api/git/pull').send({ path: mergeOk })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      expect(res.body.output).toContain('Already up to date')
    })

    it('reports a conflicted pull', async () => {
      const res = await request(app).post('/api/git/pull').send({ path: pullConflict })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(false)
      expect(res.body.conflicted).toBe(true)
    })
  })

  describe('POST /api/git/fetch', () => {
    it('fetches all remotes', async () => {
      const res = await request(app).post('/api/git/fetch').send({ path: remoteRepo })
      expect(res.status).toBe(200)
      expect(res.body.success).toBe(true)
      expect(res.body.output).toContain('From github.com')
    })

    it('denies paths outside the root with 403', async () => {
      const res = await request(app).post('/api/git/fetch').send({ path: '/etc' })
      expect(res.status).toBe(403)
    })
  })
})

describe('file watching & live events', () => {
  let server = null
  let url = ''
  // base is only known after the top-level beforeAll runs, so resolve lazily.
  let lateRepo = '' // fresh dir: never added as a root before
  let lateFile = ''

  beforeAll(async () => {
    lateRepo = path.join(base, 'late-repo')
    lateFile = path.join(lateRepo, 'late.txt')
    fs.mkdirSync(lateRepo)
    // A real (ephemeral-port) HTTP server so SSE streams can be read end-to-end.
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', resolve)
    })
    url = `http://127.0.0.1:${server.address().port}`
    startFileWatcher([root])
  })

  afterAll(async () => {
    stopFileWatcher()
    if (server !== null) await new Promise(resolve => server.close(resolve))
  })

  // Collect SSE data payloads for up to `ms` milliseconds. Resolves early when
  // the optional `until(payloads)` predicate returns true. Returns the response
  // headers plus every parsed JSON payload received in the window.
  function collectEvents(ms, until = null) {
    return new Promise(resolve => {
      const payloads = []
      let buffer = ''
      let done = false
      let headers = {}
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        req.destroy()
        resolve({ headers, payloads })
      }
      const timer = setTimeout(finish, ms)
      const req = http.get(`${url}/api/events`, res => {
        headers = res.headers
        res.setEncoding('utf8')
        res.on('data', chunk => {
          buffer += chunk
          let idx
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx)
            buffer = buffer.slice(idx + 2)
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data: ')) continue
              try {
                payloads.push(JSON.parse(line.slice(6)))
              } catch {
                // malformed frame; ignore it
              }
            }
          }
          if (until !== null && until(payloads)) finish()
        })
      })
    })
  }

  const sawChange = (payloads, p) =>
    payloads.some(e => e.type === 'fs-change' && Array.isArray(e.paths) && e.paths.includes(p))

  it('streams text/event-stream and sends an initial hello message', async () => {
    const { headers, payloads } = await collectEvents(500)
    expect(headers['content-type']).toContain('text/event-stream')
    expect(payloads.length).toBeGreaterThanOrEqual(1)
    expect(payloads[0]).toEqual({ type: 'hello' })
  })

  it('broadcasts fs-change events when a file is created on disk', async () => {
    const target = path.join(root, 'watched.txt')
    const pending = collectEvents(8000, ps => sawChange(ps, target))
    await new Promise(r => setTimeout(r, 300)) // let the stream connect first
    fs.writeFileSync(target, 'born\n')
    const { payloads } = await pending
    expect(sawChange(payloads, target)).toBe(true)
  })

  it('broadcasts fs-change events when a directory is created', async () => {
    const dir = path.join(root, 'watched-dir')
    const pending = collectEvents(8000, ps => sawChange(ps, dir))
    await new Promise(r => setTimeout(r, 300))
    fs.mkdirSync(dir)
    const { payloads } = await pending
    expect(sawChange(payloads, dir)).toBe(true)
  })

  it('does not echo changes made by the API itself', async () => {
    const target = path.join(root, 'selfwrite.txt')
    fs.writeFileSync(target, 'v1\n')
    await new Promise(r => setTimeout(r, 1500)) // let the initial add event settle

    const pending = collectEvents(900)
    const put = request(app).put('/api/file-content').send({ path: target, content: 'v2\n' })
    await new Promise(r => setTimeout(r, 150)) // PUT lands inside the collection window
    expect((await put).status).toBe(200)
    const { payloads } = await pending
    expect(sawChange(payloads, target)).toBe(false)
  })

  it('watches roots added at runtime via POST /api/roots', async () => {
    const pending = collectEvents(8000, ps => sawChange(ps, lateFile))
    await new Promise(r => setTimeout(r, 300))
    const res = await request(app).post('/api/roots').send({ path: lateRepo })
    expect(res.status).toBe(200)
    await new Promise(r => setTimeout(r, 500)) // let chokidar start watching the new root
    fs.writeFileSync(lateFile, 'late\n')
    const { payloads } = await pending
    expect(sawChange(payloads, lateFile)).toBe(true)
  }, 12_000)

  it('ignores changes inside .git and node_modules', async () => {
    const gitFile = path.join(root, '.git', 'HEAD')
    fs.mkdirSync(path.dirname(gitFile), { recursive: true })
    const nmFile = path.join(root, 'node_modules', 'pkg.txt')
    fs.mkdirSync(path.dirname(nmFile), { recursive: true })

    const pending = collectEvents(1200)
    await new Promise(r => setTimeout(r, 300))
    fs.writeFileSync(gitFile, 'ref: refs/heads/main\n')
    fs.writeFileSync(nmFile, 'dep\n')
    const { payloads } = await pending
    expect(sawChange(payloads, gitFile)).toBe(false)
    expect(sawChange(payloads, nmFile)).toBe(false)
  })
})


describe('Terraform graph / drift / registry / cost', () => {
  // root is only known after the top-level beforeAll runs, so resolve lazily.
  const dir = (name) => path.join(root, 'tf', name)

  describe('POST /api/tf/run command=graph', () => {
    it('parses terraform graph DOT into nodes and edges', async () => {
      const d = dir('graph')
      fs.mkdirSync(d, { recursive: true })
      const res = await request(app).post('/api/tf/run').send({ command: 'graph', path: d })
      expect(res.status).toBe(200)
      expect(res.body.command).toBe('graph')
      expect(res.body.exitCode).toBe(0)
      const ids = res.body.nodes.map(n => n.id)
      expect(ids).toContain('[root]')
      expect(ids).toContain('aws_instance.web')
      expect(ids).toContain('provider["registry.terraform.io/hashicorp/aws"]')
      const edge = (a, b) => res.body.edges.some(e => e[0] === a && e[1] === b)
      expect(edge('[root]', 'aws_instance.web')).toBe(true)
      expect(edge('aws_instance.web', 'provider["registry.terraform.io/hashicorp/aws"]')).toBe(true)
    })

    it('rejects an unknown command with 400', async () => {
      const d = dir('graph')
      fs.mkdirSync(d, { recursive: true })
      const res = await request(app).post('/api/tf/run').send({ command: 'destroy-everything', path: d })
      expect(res.status).toBe(400)
    })
  })

  describe('POST /api/tf/run command=drift', () => {
    it('reports drifted=true with a summary when the plan detects changes', async () => {
      const d = dir('drift')
      fs.mkdirSync(d, { recursive: true })
      const res = await request(app).post('/api/tf/run').send({ command: 'drift', path: d })
      expect(res.status).toBe(200)
      expect(res.body.command).toBe('drift')
      expect(res.body.exitCode).toBe(2)
      expect(res.body.drifted).toBe(true)
      expect(res.body.summary).toEqual({ add: 1, update: 1, replace: 1, destroy: 0 })
    })

    it('reports drifted=false when the plan detects no changes', async () => {
      const d = dir('drift-ok')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, '.plan-nochanges'), '')
      const res = await request(app).post('/api/tf/run').send({ command: 'drift', path: d })
      expect(res.status).toBe(200)
      expect(res.body.exitCode).toBe(0)
      expect(res.body.drifted).toBe(false)
    })

    it('reports drifted=null when the check times out', async () => {
      const d = dir('drift-slow')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, '.slow-plan'), '')
      const res = await request(app).post('/api/tf/run').send({ command: 'drift', path: d })
      expect(res.status).toBe(200)
      expect(res.body.timedOut).toBe(true)
      expect(res.body.exitCode).toBeNull()
      expect(res.body.drifted).toBeNull()
    })
  })

  describe('GET /api/tf/registry/module', () => {
    it('proxies the registry and sorts versions newest-first', async () => {
      const res = await request(app)
        .get('/api/tf/registry/module')
        .query({ ns: 'hashicorp', name: 'consul', provider: 'aws' })
      expect(res.status).toBe(200)
      expect(res.body.namespace).toBe('hashicorp')
      expect(res.body.source).toBe('registry.terraform.io/hashicorp/consul/aws')
      expect(res.body.versions.map(v => v.version)).toEqual(['1.2.3', '1.1.0', '1.0.0'])
    })

    it('normalizes object-form versions and passes through description + downloads', async () => {
      const res = await request(app)
        .get('/api/tf/registry/module')
        .query({ ns: 'acme', name: 'widget', provider: 'aws' })
      expect(res.status).toBe(200)
      expect(res.body.description).toBe('A fake widget module for tests')
      expect(res.body.downloads).toBe(123456)
      expect(res.body.versions.map(v => v.version)).toEqual(['2.0.0', '1.9.0'])
      expect(res.body.versions[0].publishedAt).toBe('2025-01-01T00:00:00Z')
    })

    it('rejects invalid identifiers with 400 before any upstream call', async () => {
      const res = await request(app)
        .get('/api/tf/registry/module')
        .query({ ns: '../etc', name: 'consul', provider: 'aws' })
      expect(res.status).toBe(400)
    })

    it('maps an upstream 404 to a clean 404', async () => {
      const res = await request(app)
        .get('/api/tf/registry/module')
        .query({ ns: 'hashicorp', name: 'nope', provider: 'aws' })
      expect(res.status).toBe(404)
    })
  })

  describe('cost estimation (infracost)', () => {
    it('reports availability when the binary is on PATH', async () => {
      const res = await request(app).get('/api/tf/cost-availability')
      expect(res.status).toBe(200)
      expect(res.body.available).toBe(true)
    })

    it('runs infracost breakdown and parses resources + total', async () => {
      const d = dir('cost')
      fs.mkdirSync(d, { recursive: true })
      const res = await request(app).post('/api/tf/cost').send({ path: d })
      expect(res.status).toBe(200)
      expect(res.body.exitCode).toBe(0)
      expect(res.body.currencySymbol).toBe('$')
      expect(res.body.totalMonthlyCost).toBeCloseTo(37.46)
      expect(res.body.resources.map(r => r.address)).toEqual(['aws_instance.web', 'aws_s3_bucket.logs'])
    })

    it('reports a failing infracost run with an empty estimate and raw output', async () => {
      const d = dir('cost-fail')
      fs.mkdirSync(d, { recursive: true })
      fs.writeFileSync(path.join(d, '.infracost-fail'), '')
      const res = await request(app).post('/api/tf/cost').send({ path: d })
      expect(res.status).toBe(200)
      expect(res.body.exitCode).toBe(1)
      expect(res.body.totalMonthlyCost).toBeNull()
      expect(res.body.resources).toEqual([])
      expect(res.body.output).toContain('fake infracost')
    })

    it('rejects a path outside the allowed roots', async () => {
      const res = await request(app).post('/api/tf/cost').send({ path: '/etc' })
      expect(res.status).toBe(403)
    })
  })
})

// ---------------------------------------------------------------------------
// Git credentials (GitHub/GitLab): persistent encrypted store + askpass auth.
// Reuses the same TF_CODE_CRED_DIR store as the cloud suite, which ends with no
// store present — this block starts from that clean slate and manages its own.
// ---------------------------------------------------------------------------

describe('git credentials (/api/git/credentials*)', () => {
  const PASS = 'git-creds-pass-12345'
  const GH_TOKEN = 'gh-token-abc123'
  const GL_TOKEN = 'gl-token-xyz789'
  const storeFile = () => path.join(process.env.TF_CODE_CRED_DIR, 'credentials.enc')

  it('reports an empty git credential subset when nothing is stored', async () => {
    const res = await request(app).get('/api/git/credentials')
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toEqual({ exists: false, providers: [], unlocked: false, stored: {} })
  })

  it('rejects git providers on /api/cloud/login (no OAuth for git)', async () => {
    for (const provider of ['github', 'gitlab']) {
      const res = await request(app).post('/api/cloud/login').send({ provider })
      expect(res.status).toBe(400)
      expect(res.body.error).toContain('push/pull/fetch')
    }
  })

  it('creates the store with git credentials, encrypted at rest', async () => {
    const res = await request(app).post('/api/cloud/credentials').send({
      action: 'create',
      passphrase: PASS,
      credentials: {
        github: { username: 'octo', token: GH_TOKEN, host: '' },
        gitlab: { username: 'gl-user', token: GL_TOKEN, host: 'gitlab.example.com' },
      },
    })
    expect(res.status).toBe(200)
    expect(res.body.exists).toBe(true)
    expect([...res.body.providers].sort()).toEqual(['github', 'gitlab'])
    // create leaves the store unlocked so a test can run immediately.
    expect(res.body.unlocked).toBe(true)
    expect(JSON.stringify(res.body)).not.toContain(GH_TOKEN)

    const raw = fs.readFileSync(storeFile(), 'utf-8')
    expect(raw).not.toContain(GH_TOKEN)
    expect(raw).not.toContain(GL_TOKEN)

    // Non-secret git metadata is persisted in the file's meta (visible while
    // locked and across restarts); tokens stay inside the ciphertext.
    const parsed = JSON.parse(raw)
    expect(parsed.meta.git.github).toEqual({ username: 'octo', host: 'github.com', hasToken: true })
    expect(parsed.meta.git.gitlab).toEqual({ username: 'gl-user', host: 'gitlab.example.com', hasToken: true })
  })

  it('reports git providers + stored metadata without secrets', async () => {
    const res = await request(app).get('/api/git/credentials')
    expect(res.status).toBe(200)
    expect(res.body.exists).toBe(true)
    expect([...res.body.providers].sort()).toEqual(['github', 'gitlab'])
    expect(res.body.unlocked).toBe(true)

    // Metadata stays readable while locked (and across restarts): no secrets.
    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    const locked = await request(app).get('/api/git/credentials')
    expect(locked.body.unlocked).toBe(false)
    expect(locked.body.stored.github).toEqual({ username: 'octo', host: 'github.com', hasToken: true })
    expect(JSON.stringify(locked.body)).not.toContain(GH_TOKEN)
  })

  it('backfills git metadata on unlock for legacy stores (no meta.git)', async () => {
    // Simulate a store written before meta.git existed: strip the key from disk.
    const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf-8'))
    delete raw.meta.git
    fs.writeFileSync(storeFile(), JSON.stringify(raw))

    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    const after = JSON.parse(fs.readFileSync(storeFile(), 'utf-8'))
    expect(after.meta.git.github.username).toBe('octo')
    expect(after.meta.git.gitlab.host).toBe('gitlab.example.com')
  })

  it('push uses a temporary broker without passing tokens in the git environment', async () => {
    const d = path.join(root, 'git-creds-repo')
    fs.mkdirSync(path.join(d, '.git'), { recursive: true })

    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    let res = await request(app).post('/api/git/push').send({ path: d })
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)

    // Each push/pull/fetch records exactly 6 lines; group them into blocks.
    const readEnvLog = () => {
      const lines = fs.readFileSync(path.join(d, '.git', 'env-log'), 'utf-8').trim().split('\n')
      const blocks = []
      for (let i = 0; i < lines.length; i += 6) {
        blocks.push(Object.fromEntries(lines.slice(i, i + 6).map((l) => l.split('='))))
      }
      return blocks
    }
    let envs = readEnvLog()
    expect(envs).toHaveLength(1)
    const unlocked = envs[0]
    expect(unlocked.GIT_TERMINAL_PROMPT).toBe('0')
    expect(unlocked.TC_GH_HOST).toBe('')
    expect(unlocked.TC_GH_USER).toBe('')
    expect(unlocked.TC_GH_TOKEN).toBe('')
    expect(unlocked.TC_GL_HOST).toBe('')
    expect(unlocked.GIT_ASKPASS).not.toBe('')
    expect(fs.existsSync(unlocked.GIT_ASKPASS)).toBe(false)

    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    res = await request(app).post('/api/git/push').send({ path: d })
    expect(res.status).toBe(200)

    envs = readEnvLog()
    expect(envs).toHaveLength(2)
    const locked = envs[1]
    expect(locked.GIT_TERMINAL_PROMPT).toBe('0')
    expect(locked.TC_GH_HOST).toBe('')
    expect(locked.TC_GH_TOKEN).toBe('')
    expect(locked.GIT_ASKPASS).toBe('')
  })

  it('tests inline credentials against the provider user API', async () => {
    const calls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, opts) => {
      calls.push({ url: String(url), headers: opts?.headers ?? {} })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ login: 'octo' }) })
    }
    try {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github', token: 'inline-tok' })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ ok: true, provider: 'github', host: 'github.com', identity: 'octo' })
      // github.com's API lives on api.github.com — /api/v3 on the web host 404s.
      expect(calls[0].url).toBe('https://api.github.com/user')
      expect(calls[0].headers.Authorization).toBe('Bearer inline-tok')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('uses /api/v3 on the instance host for self-hosted GitHub', async () => {
    const calls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (url) => {
      calls.push(String(url))
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ login: 'ghe' }) })
    }
    try {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github', token: 't', host: 'ghe.example.com' })
      expect(res.status).toBe(200)
      expect(calls[0]).toBe('https://ghe.example.com/api/v3/user')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('tests stored gitlab credentials with the PRIVATE-TOKEN header', async () => {
    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    const calls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (url, opts) => {
      calls.push({ url: String(url), headers: opts?.headers ?? {} })
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ username: 'gl-user' }) })
    }
    try {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'gitlab' })
      expect(res.status).toBe(200)
      expect(res.body.identity).toBe('gl-user')
      expect(res.body.host).toBe('gitlab.example.com')
      expect(calls[0].url).toBe('https://gitlab.example.com/api/v4/user')
      expect(calls[0].headers['PRIVATE-TOKEN']).toBe(GL_TOKEN)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('never forwards a stored token to a different host', async () => {
    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    let called = false
    const realFetch = globalThis.fetch
    globalThis.fetch = () => { called = true; throw new Error('unexpected network call') }
    try {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github', host: 'other.example' })
      expect(res.status).toBe(400)
      expect(called).toBe(false)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('rejects hosts containing a URL, userinfo, or a path', async () => {
    for (const host of ['https://github.com', 'trusted.example@evil.example', 'example.com/path']) {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github', host, token: 'dummy' })
      expect(res.status).toBe(400)
    }
  })

  it('maps an upstream auth rejection to a clean 401', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = () => Promise.resolve({ ok: false, status: 401, json: () => Promise.reject(new Error('no body')) })
    try {
      const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github', token: 'bad-tok' })
      expect(res.status).toBe(401)
      expect(res.body.error).toContain('Authentication rejected by GitHub')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('requires the store to be unlocked when testing stored credentials', async () => {
    await request(app).post('/api/cloud/credentials').send({ action: 'lock' })
    const res = await request(app).post('/api/git/credentials/test').send({ provider: 'github' })
    expect(res.status).toBe(401)
    expect(res.body.error).toContain('unlock the store')
  })

  it('rejects an unknown provider on the test endpoint', async () => {
    const res = await request(app).post('/api/git/credentials/test').send({ provider: 'bitbucket' })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain('github, gitlab')
  })

  it('reports a Git executable that cannot be started', async () => {
    const blocked = path.join(base, 'blocked-git-bin')
    fs.mkdirSync(blocked, { recursive: true })
    fs.writeFileSync(path.join(blocked, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o600 })
    const previousPath = process.env.PATH
    process.env.PATH = blocked
    try {
      const res = await request(app).post('/api/git/push').send({ path: root, branch: 'main' })
      expect(res.status).toBe(500)
      expect(res.body.error).toBe('git push failed')
    } finally {
      process.env.PATH = previousPath
    }
  })

  it('answers only HTTPS prompts for the saved host, including repository paths', async () => {
    await request(app).post('/api/cloud/credentials').send({ action: 'unlock', passphrase: PASS })
    const d = path.join(root, 'git-askpass-repo')
    fs.mkdirSync(path.join(d, '.git'), { recursive: true })
    const run = async (prompt) => {
      fs.writeFileSync(path.join(d, '.git', 'askpass-prompt'), prompt)
      const result = await request(app).post('/api/git/push').send({ path: d })
      expect(result.status).toBe(200)
      return {
        code: Number(fs.readFileSync(path.join(d, '.git', 'askpass-code'), 'utf-8').trim()),
        value: fs.readFileSync(path.join(d, '.git', 'askpass-result'), 'utf-8').trim()
      }
    }
    expect(await run("Username for 'https://github.com': ")).toEqual({ code: 0, value: 'octo' })
    expect(await run("Password for 'https://octo@github.com/owner/repo.git': ")).toEqual({ code: 0, value: GH_TOKEN })
    expect((await run("Password for 'http://github.com': ")).code).toBe(1)
    expect((await run("Username for 'https://unknown.example': ")).code).toBe(1)
    expect((await run('Password for "octo@github.com": ')).code).toBe(1)
  })

  it('updates Git identifiers without replacing the token or host', async () => {
    const res = await request(app).post('/api/cloud/credentials').send({
      action: 'update', passphrase: PASS, credentials: { github: { username: 'new-user' } }
    })
    expect(res.status).toBe(200)
    const status = await request(app).get('/api/git/credentials')
    expect(status.body.stored.github).toEqual({ username: 'new-user', host: 'github.com', hasToken: true })
  })

  it('removes Git providers without deleting cloud credentials', async () => {
    const added = await request(app).post('/api/cloud/credentials').send({
      action: 'update', passphrase: PASS, credentials: { aws: { accessKeyId: 'DUMMY-AWS', secretAccessKey: 'dummy-secret' } }
    })
    expect(added.status).toBe(200)
    const removed = await request(app).post('/api/cloud/credentials').send({
      action: 'update', passphrase: PASS, credentials: {}, removeProviders: ['github', 'gitlab']
    })
    expect(removed.status).toBe(200)
    expect(removed.body.providers).toEqual(['aws'])
    const status = await request(app).get('/api/cloud/status')
    expect(status.body.details.aws.accessKeyId).toBe('DUMMY-AWS')
  })

  it('cleans up the store', async () => {
    const res = await request(app).post('/api/cloud/credentials').send({ action: 'delete', passphrase: PASS })
    expect(res.status).toBe(200)
    const status = await request(app).get('/api/git/credentials')
    expect(status.body.exists).toBe(false)
  })
})

describe('shared busy lock between terraform and git', () => {
  const tfDir = (name) => path.join(root, 'tf', name)

  // A repository root whose subfolders each carry a .git fixture so the fake
  // git resolves --show-toplevel to repoRoot from any of them.
  const makeRepo = (name, folders = []) => {
    const repoRoot = tfDir(name)
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    fs.writeFileSync(path.join(repoRoot, '.git', 'toplevel'), `${repoRoot}\n`)
    for (const folder of folders) {
      const dir = path.join(repoRoot, folder)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      fs.mkdirSync(path.join(dir, '.git'))
      fs.writeFileSync(path.join(dir, '.git', 'toplevel'), `${repoRoot}\n`)
    }
    return repoRoot
  }

  // Start a gated plan in dir; resolves once the process is provably in flight.
  const holdPlan = async (dir) => {
    execFileSync('mkfifo', [path.join(dir, '.plan-gate')])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: dir }).then(r => r)
    await waitForMarker(path.join(dir, '.plan-ready'))
    return { plan, release: () => fs.writeFileSync(path.join(dir, '.plan-gate'), 'continue\n') }
  }

  // Start a gated git op in dir (op = the $1 of the git command); resolves once
  // the process is blocked, which happens only after the handler took the lock.
  const holdGitOp = async (dir, op, send) => {
    execFileSync('mkfifo', [path.join(dir, '.git', `op-gate-${op}`)])
    const pending = send().then(r => r)
    await waitForMarker(path.join(dir, '.git', 'op-ready'))
    return { pending, release: () => fs.writeFileSync(path.join(dir, '.git', `op-gate-${op}`), 'continue\n') }
  }

  describe('branch creation with checkout (switch:true)', () => {
    it('refuses branch creation with switch:true while terraform runs in a sibling folder', async () => {
      const repoRoot = makeRepo('branch-lock-a', ['sub-a', 'sub-b'])
      const subA = path.join(repoRoot, 'sub-a')
      const subB = path.join(repoRoot, 'sub-b')
      const held = await holdPlan(subB)
      try {
        const res = await request(app).post('/api/git/branch').send({ path: subA, name: 'feature', from: 'other-ref', switch: true })
        expect(res.status).toBe(409)
        expect(res.body.error).toContain('terraform')
        // The blocked branch creation must not have reached git itself.
        expect(fs.existsSync(path.join(subA, '.git', 'op-log'))).toBe(false)
      } finally {
        held.release()
      }
      await held.plan
    })

    it('refuses a terraform run while branch creation with switch:true is held in a sibling folder', async () => {
      const repoRoot = makeRepo('branch-lock-b', ['sub-a', 'sub-b'])
      const subA = path.join(repoRoot, 'sub-a')
      const subB = path.join(repoRoot, 'sub-b')
      const sendBranch = () => request(app).post('/api/git/branch').send({ path: subA, name: 'feature', from: 'other-ref', switch: true })
      const held = await holdGitOp(subA, 'checkout', sendBranch)
      try {
        const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: subB })
        expect(res.status).toBe(409)
        expect(res.body.error).toContain('git')
        // The blocked plan must not have reached terraform itself.
        expect(fs.existsSync(path.join(subB, '.plan-args'))).toBe(false)
      } finally {
        held.release()
      }
      const branch = await held.pending
      expect(branch.status).toBe(200)
      expect(branch.body).toEqual({ created: 'feature', switched: true })
      // The released checkout used the requested start reference.
      expect(fs.readFileSync(path.join(subA, '.git', 'op-log'), 'utf-8').split('\n')).toContain('checkout -b feature other-ref')
    })

    it('keeps per-directory locking for branch creation without switch', async () => {
      const dir = tfDir('branch-noswitch-lock')
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      const held = await holdPlan(dir)
      try {
        // switch:false only creates a ref; the per-directory lock still applies.
        const res = await request(app).post('/api/git/branch').send({ path: dir, name: 'plain', from: 'main' })
        expect(res.status).toBe(409)
        expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
      } finally {
        held.release()
      }
      await held.plan
    })

    it('releases the lock when branch creation with switch:true fails', async () => {
      const dir = tfDir('branch-fail-lock')
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      fs.writeFileSync(path.join(dir, '.git', 'checkout-fail'), '')
      const res = await request(app).post('/api/git/branch').send({ path: dir, name: 'doomed', switch: true })
      expect(res.status).toBe(400)
      // The failed command must not leave the directory locked.
      const followUp = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(followUp.status).toBe(200)
    })
  })

  describe('working-tree root resolution failures', () => {
    // Every operation that can rewrite the working tree, with its request.
    const ops = [
      ['checkout', (d) => request(app).post('/api/git/checkout').send({ path: d, ref: 'other' })],
      ['merge', (d) => request(app).post('/api/git/merge').send({ path: d, branch: 'other' })],
      ['pull', (d) => request(app).post('/api/git/pull').send({ path: d })],
      ['rebase', (d) => request(app).post('/api/git/rebase').send({ path: d, branch: 'other' })],
      ['rebase-step', (d) => request(app).post('/api/git/rebase-step').send({ path: d, action: 'continue' })],
      ['branch switch:true', (d) => request(app).post('/api/git/branch').send({ path: d, name: 'nb', switch: true })],
    ]
    const slug = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-')

    const freshRepo = (name) => {
      const dir = tfDir(name)
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      return dir
    }

    // The op must be refused before git runs, and the directory left unlocked.
    // `clear` restores a healthy repository before the follow-up assertion.
    const assertStopped = async (send, dir, clear) => {
      const res = await send(dir)
      expect(res.status).toBe(500)
      expect(res.body.error).toContain('working tree root')
      // The blocked mutation must not have reached git itself.
      expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
      clear()
      // A subsequent valid operation is not left blocked.
      const followUp = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
      expect(followUp.status).toBe(200)
    }

    it.each(ops)('stops %s when the root lookup returns an empty result', async (label, send) => {
      const dir = freshRepo(`root-empty-${slug(label)}`)
      const toplevel = path.join(dir, '.git', 'toplevel')
      fs.writeFileSync(toplevel, '') // exists but empty
      await assertStopped(send, dir, () => fs.rmSync(toplevel, { force: true }))
    })

    it.each(ops)('stops %s when the root lookup fails', async (label, send) => {
      const dir = freshRepo(`root-fail-${slug(label)}`)
      const marker = path.join(dir, '.git', 'revparse-fail')
      fs.writeFileSync(marker, '')
      await assertStopped(send, dir, () => fs.rmSync(marker, { force: true }))
    })

    it.each(ops)('stops %s when the reported root cannot be resolved', async (label, send) => {
      const dir = freshRepo(`root-vanished-${slug(label)}`)
      const toplevel = path.join(dir, '.git', 'toplevel')
      fs.writeFileSync(toplevel, `${dir}/vanished\n`)
      await assertStopped(send, dir, () => fs.rmSync(toplevel, { force: true }))
    })

    it.each(ops)('keeps the missing-git response for %s when git is not on PATH', async (label, send) => {
      const dir = freshRepo(`root-nogit-${slug(label)}`)
      const emptyBin = path.join(base, 'empty-bin')
      fs.mkdirSync(emptyBin, { recursive: true })
      const previousPath = process.env.PATH
      process.env.PATH = emptyBin
      try {
        const res = await send(dir)
        expect(res.status).toBe(503)
        expect(res.body.error).toBe('git executable not found in PATH')
        expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
      } finally {
        process.env.PATH = previousPath
      }
    })

    it('stops working-tree-changing ops when the root lookup times out', async () => {
      // Isolated server instance with a short git timeout so the suite does not
      // wait for the production default (GIT_TIMEOUT_MS is read at import). The
      // main app above keeps its own module state; resetModules only affects
      // this fresh import.
      const previous = process.env.GIT_TIMEOUT_MS
      process.env.GIT_TIMEOUT_MS = '300'
      try {
        vi.resetModules()
        const isoModule = await import('./server.cjs')
        const dir = tfDir('root-slow')
        fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
        fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
        fs.writeFileSync(path.join(dir, '.git', 'revparse-slow'), '')
        const started = Date.now()
        const res = await request(isoModule.default).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(res.status).toBe(500)
        expect(res.body.error).toContain('working tree root')
        // Bounded by the 300ms test timeout, not the production default.
        expect(Date.now() - started).toBeLessThan(10_000)
        expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
        // A subsequent valid operation on the isolated instance is not blocked.
        fs.rmSync(path.join(dir, '.git', 'revparse-slow'), { force: true })
        const followUp = await request(isoModule.default).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(followUp.status).toBe(200)
      } finally {
        if (previous === undefined) delete process.env.GIT_TIMEOUT_MS
        else process.env.GIT_TIMEOUT_MS = previous
      }
    }, 30_000)

    it('still allows git init in a new non-repository directory', async () => {
      const dir = tfDir('init-after-root-fail')
      fs.mkdirSync(dir) // no .git at all: root lookup would fail, but init is exempt
      const res = await request(app).post('/api/git/init').send({ path: dir })
      expect(res.status).toBe(200)
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(true)
    })

    it('preserves spaces in working-tree root names, including a trailing space', async () => {
      const repoRoot = path.join(root, 'tf', 'spaced repo ') // inner + trailing space
      fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
      fs.writeFileSync(path.join(repoRoot, '.git', 'toplevel'), `${repoRoot}\n`)
      const project = path.join(repoRoot, 'infra')
      fs.mkdirSync(project, { recursive: true })
      fs.writeFileSync(path.join(project, 'main.tf'), 'resource "s" "t" {}\n')
      const held = await holdPlan(project)
      try {
        // The scope must keep the trailing space to match the terraform lock.
        const res = await request(app).post('/api/git/checkout').send({ path: repoRoot, ref: 'other' })
        expect(res.status).toBe(409)
        expect(res.body.error).toContain('terraform')
      } finally {
        held.release()
      }
      await held.plan
    })
  })

  describe('terraform entry points share the lock', () => {
    const planDir = (name) => {
      const dir = tfDir(name)
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      return dir
    }

    it('blocks run-stream and plan-json while a plan is in flight', async () => {
      const dir = planDir('shared-lock-tf')
      // First get a valid preview id from an un-gated plan.
      const first = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(first.status).toBe(200)
      const previewId = first.body.previewId
      expect(previewId).toMatch(/^[a-f0-9]{32}$/)

      execFileSync('mkfifo', [path.join(dir, '.plan-gate')])
      const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: dir }).then(r => r)
      await waitForMarker(path.join(dir, '.plan-ready'))
      try {
        const streamed = await request(app).get('/api/tf/run-stream').query({ command: 'plan', path: dir })
        expect(streamed.status).toBe(409)
        const json = await request(app).post('/api/tf/plan-json').send({ path: dir, previewId })
        expect(json.status).toBe(409)
        expect(json.body.error).toContain('terraform')
      } finally {
        fs.writeFileSync(path.join(dir, '.plan-gate'), 'continue\n')
      }
      await plan
    })

    it('blocks a git checkout while plan-json is in flight', async () => {
      const dir = planDir('shared-lock-pj')
      const first = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(first.status).toBe(200)
      execFileSync('mkfifo', [path.join(dir, '.plan-gate')])
      const json = request(app).post('/api/tf/plan-json').send({ path: dir, previewId: first.body.previewId }).then(r => r)
      await waitForMarker(path.join(dir, '.plan-ready'))
      try {
        const checkout = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(checkout.status).toBe(409)
        expect(checkout.body.error).toContain('terraform')
        expect(fs.existsSync(path.join(dir, '.git', 'op-log'))).toBe(false)
      } finally {
        fs.writeFileSync(path.join(dir, '.plan-gate'), 'continue\n')
      }
      const done = await json
      expect(done.status).toBe(200)
      expect(done.headers['cache-control']).toBe('no-store')
      expect(JSON.parse(done.body.rawJson).format_version).toBe('1.0')
    })

    it('releases the plan-json lock when temporary cleanup fails', async () => {
      const dir = planDir('shared-lock-cleanup')
      const first = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(first.status).toBe(200)

      const before = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('terracode-plan-'))
      const originalRmSync = fs.rmSync.bind(fs)
      const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
        if (typeof target === 'string' && target.startsWith(path.join(os.tmpdir(), 'terracode-plan-'))) {
          throw new Error('simulated cleanup failure')
        }
        return originalRmSync(target, options)
      })
      try {
        const json = await request(app).post('/api/tf/plan-json').send({ path: dir, previewId: first.body.previewId })
        // The successful response is preserved even though cleanup failed.
        expect(json.status).toBe(200)
        expect(JSON.parse(json.body.rawJson).format_version).toBe('1.0')
      } finally {
        spy.mockRestore()
      }
      // The failed removal left the private temp dir behind; clean it up here.
      const after = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('terracode-plan-'))
      const leftovers = after.filter(n => !before.includes(n))
      expect(leftovers.length).toBe(1) // proves rmSync really failed for the server
      for (const name of leftovers) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true })
      // The lock was released despite the cleanup failure.
      const followUp = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(followUp.status).toBe(200)
    })

    it('answers an error and releases the lock when writing the private plan fails', async () => {
      const dir = planDir('shared-lock-writefail')
      const first = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(first.status).toBe(200)

      const spy = vi.spyOn(fs, 'mkdtempSync').mockImplementation(() => { throw new Error('simulated mkdtemp failure') })
      try {
        const res = await request(app).post('/api/tf/plan-json').send({ path: dir, previewId: first.body.previewId })
        expect(res.status).toBe(500)
        expect(res.body.error).toContain('Could not render the saved plan as JSON')
      } finally {
        spy.mockRestore()
      }
      // The failed request must not leave the directory locked.
      const followUp = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
      expect(followUp.status).toBe(200)
    })

    it('releases the terraform lock after a failed command', async () => {
      const dir = planDir('lock-failed-cmd')
      fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "bad" "x" {}\nINVALID\n')
      try {
        const res = await request(app).post('/api/tf/run').send({ command: 'validate', path: dir })
        expect(res.status).toBe(200)
        expect(res.body.exitCode).toBe(1)
        // The failed command must not leave the directory locked.
        const followUp = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(followUp.status).toBe(200)
      } finally {
        fs.writeFileSync(path.join(dir, 'main.tf'), 'resource "s" "t" {}\n')
      }
    })

    it('releases the terraform lock after a timeout', async () => {
      const dir = planDir('lock-timeout')
      fs.writeFileSync(path.join(dir, '.slow-plan'), '')
      try {
        const res = await request(app).post('/api/tf/run').send({ command: 'plan', path: dir })
        expect(res.status).toBe(200)
        expect(res.body.timedOut).toBe(true)
        // The killed plan must not leave the directory locked.
        const followUp = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(followUp.status).toBe(200)
      } finally {
        fs.rmSync(path.join(dir, '.slow-plan'), { force: true })
      }
    }, 15_000)

    it('keeps the lock for a disconnected streaming client until the process finishes', async () => {
      const dir = planDir('lock-stream-disconnect')
      execFileSync('mkfifo', [path.join(dir, '.plan-gate')])

      // Drive the SSE endpoint over a real socket so the client can disconnect.
      const listener = app.listen(0)
      await new Promise(resolve => listener.once('listening', resolve))
      try {
        const port = listener.address().port
        const req = http.get({ host: '127.0.0.1', port, path: `/api/tf/run-stream?command=plan&path=${encodeURIComponent(dir)}` })
        await waitForMarker(path.join(dir, '.plan-ready')) // plan in flight, lock held
        req.destroy() // disconnect the streaming client mid-run

        const blocked = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
        expect(blocked.status).toBe(409) // lock kept while the process still runs

        fs.writeFileSync(path.join(dir, '.plan-gate'), 'continue\n')
        // Wait until the plan finishes and releases the lock (bounded probe loop).
        let released = false
        for (let i = 0; i < 50 && !released; i++) {
          const probe = await request(app).post('/api/git/checkout').send({ path: dir, ref: 'other' })
          if (probe.status === 200) released = true
          else await new Promise(resolve => setTimeout(resolve, 100))
        }
        expect(released).toBe(true)
      } finally {
        fs.rmSync(path.join(dir, '.plan-gate'), { force: true })
        listener.close()
      }
    }, 20_000)
  })

  describe('path boundaries', () => {
    it('blocks a checkout in a child folder while terraform runs at the repository root', async () => {
      const repoRoot = makeRepo('boundary-parent', ['infra'])
      fs.writeFileSync(path.join(repoRoot, 'main.tf'), 'resource "s" "t" {}\n')
      const held = await holdPlan(repoRoot)
      try {
        const res = await request(app).post('/api/git/checkout').send({ path: path.join(repoRoot, 'infra'), ref: 'other' })
        expect(res.status).toBe(409)
        expect(res.body.error).toContain('terraform')
      } finally {
        held.release()
      }
      await held.plan
    })

    it('does not block operations in independent repositories', async () => {
      const repoA = makeRepo('boundary-repo-a', ['proj'])
      const repoB = makeRepo('boundary-repo-b', ['proj'])
      const held = await holdPlan(path.join(repoA, 'proj'))
      try {
        const res = await request(app).post('/api/git/checkout').send({ path: path.join(repoB, 'proj'), ref: 'other' })
        expect(res.status).toBe(200)
        // The independent repository's git was actually invoked.
        expect(fs.readFileSync(path.join(repoB, 'proj', '.git', 'op-log'), 'utf-8').split('\n')).toContain('checkout other')
      } finally {
        held.release()
      }
      await held.plan
    })

    it('treats a symlink alias of the repository root as the same project', async () => {
      const realRoot = tfDir('boundary-symlink-real')
      fs.mkdirSync(path.join(realRoot, '.git'), { recursive: true })
      // The fake git reports the SYMLINK path as toplevel; the server must
      // canonicalize it so the lock matches the real directory.
      const alias = path.join(root, 'tf', 'boundary-symlink-alias')
      fs.symlinkSync(realRoot, alias)
      fs.writeFileSync(path.join(realRoot, '.git', 'toplevel'), `${alias}\n`)
      const project = path.join(realRoot, 'infra')
      fs.mkdirSync(project, { recursive: true })
      fs.writeFileSync(path.join(project, 'main.tf'), 'resource "s" "t" {}\n')
      const held = await holdPlan(project)
      try {
        // Request via the canonical root; scope resolves alias -> realRoot.
        const res = await request(app).post('/api/git/checkout').send({ path: realRoot, ref: 'other' })
        expect(res.status).toBe(409)
        expect(res.body.error).toContain('terraform')
      } finally {
        held.release()
      }
      await held.plan
    })

    it('does not treat similarly named sibling paths as nested', async () => {
      const repoA = makeRepo('boundary-similar-a', ['proj'])
      const repoB = makeRepo('boundary-similar-ab', ['proj']) // name extends repo A's
      const held = await holdPlan(path.join(repoA, 'proj'))
      try {
        const res = await request(app).post('/api/git/checkout').send({ path: path.join(repoB, 'proj'), ref: 'other' })
        expect(res.status).toBe(200)
      } finally {
        held.release()
      }
      await held.plan
    })
  })
})

describe('selective commits with real Git', () => {
  let savedPath
  let savedGlobalConfig
  let savedNoSystem
  const git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim()
  const makeRepo = () => {
    const dir = fs.mkdtempSync(path.join(root, 'selective-git-'))
    git(dir, ['init', '-q'])
    git(dir, ['config', 'user.name', 'Test User'])
    git(dir, ['config', 'user.email', 'test@example.invalid'])
    return dir
  }

  beforeAll(() => {
    savedPath = process.env.PATH
    savedGlobalConfig = process.env.GIT_CONFIG_GLOBAL
    savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM
    process.env.PATH = savedPath.split(path.delimiter).filter(dir => dir !== path.join(base, 'bin')).join(path.delimiter)
    process.env.GIT_CONFIG_GLOBAL = path.join(base, 'empty-git-config')
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
  })
  afterAll(() => {
    process.env.PATH = savedPath
    if (savedGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGlobalConfig
    if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem
  })

  it('commits only selected files and preserves unrelated staged changes', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'before\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'initial'])
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'already staged\n')
    fs.writeFileSync(path.join(dir, 'modules-registry.tf'), 'selected module\n')
    fs.writeFileSync(path.join(dir, 'tf.plan'), 'unselected plan\n')
    git(dir, ['add', 'staged.txt'])
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'unstaged after staging\n')
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'selected', files: ['modules-registry.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-only', 'HEAD'])).toBe('modules-registry.tf')
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.txt')
    expect(git(dir, ['show', ':staged.txt'])).toBe('already staged')
    expect(fs.readFileSync(path.join(dir, 'staged.txt'), 'utf-8')).toBe('unstaged after staging\n')
    expect(fs.readFileSync(path.join(dir, 'tf.plan'), 'utf-8')).toBe('unselected plan\n')
  })

  it('does not commit unrelated staged files when the selected file has no changes', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'selected.txt'), 'unchanged\n')
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'before\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'initial'])
    const before = git(dir, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(dir, 'staged.txt'), 'other change\n')
    git(dir, ['add', 'staged.txt'])
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'selected', files: ['selected.txt'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(false)
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(before)
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.txt')
  })

  it('rejects a malformed explicit file list without staging anything', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'new.txt'), 'untracked\n')
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'invalid', files: null })
    expect(res.status).toBe(400)
    expect(git(dir, ['status', '--porcelain'])).toBe('?? new.txt')
  })

  it('commits only a selected file when creating the first commit', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'selected.tf'), 'selected\n')
    fs.writeFileSync(path.join(dir, 'staged.tf'), 'staged\n')
    git(dir, ['add', 'staged.tf'])
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'initial', files: ['selected.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-only', 'HEAD'])).toBe('selected.tf')
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.tf')
  })

  it('uses a literal filename instead of expanding Git pathspec patterns', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, '*.tf'), 'selected\n')
    fs.writeFileSync(path.join(dir, 'other.tf'), 'untracked\n')
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'literal', files: ['*.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-only', 'HEAD'])).toBe('*.tf')
    expect(git(dir, ['status', '--porcelain'])).toBe('?? other.tf')
  })

  it('commits selected deletions without including other staged changes', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'delete.tf'), 'remove\n')
    fs.writeFileSync(path.join(dir, 'staged.tf'), 'before\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'initial'])
    fs.rmSync(path.join(dir, 'delete.tf'))
    fs.writeFileSync(path.join(dir, 'staged.tf'), 'other change\n')
    git(dir, ['add', 'staged.tf'])
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'delete', files: ['delete.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-status', 'HEAD'])).toBe('D\tdelete.tf')
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.tf')
  })

  it('commits an already staged rename without including other staged changes', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'old.tf'), 'rename\n')
    fs.writeFileSync(path.join(dir, 'staged.tf'), 'before\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'initial'])
    git(dir, ['mv', 'old.tf', 'new.tf'])
    fs.writeFileSync(path.join(dir, 'staged.tf'), 'other change\n')
    git(dir, ['add', 'staged.tf'])
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'rename', files: ['old.tf', 'new.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-status', 'HEAD'])).toBe('R100\told.tf\tnew.tf')
    expect(git(dir, ['diff', '--cached', '--name-only'])).toBe('staged.tf')
  })

  it('commits a selected already staged deletion', async () => {
    const dir = makeRepo()
    fs.writeFileSync(path.join(dir, 'delete.tf'), 'remove\n')
    git(dir, ['add', '.'])
    git(dir, ['commit', '-qm', 'initial'])
    git(dir, ['rm', '-q', 'delete.tf'])
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'delete', files: ['delete.tf'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-status', 'HEAD'])).toBe('D\tdelete.tf')
  })

  it('commits a selected untracked directory while leaving other files untracked', async () => {
    const dir = makeRepo()
    fs.mkdirSync(path.join(dir, 'aws', 'bucket'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'aws', 'bucket', 'modules-registry.tf'), 'module\n')
    fs.writeFileSync(path.join(dir, '.terraform-version'), '1.4.0\n')
    const res = await request(app).post('/api/git/commit').send({ path: dir, message: 'directory', files: ['aws/'] })
    expect(res.status).toBe(200)
    expect(res.body.committed).toBe(true)
    expect(git(dir, ['show', '--format=', '--name-only', 'HEAD'])).toBe('aws/bucket/modules-registry.tf')
    expect(git(dir, ['status', '--porcelain'])).toBe('?? .terraform-version')
  })

})

describe('shared lock with real Git (no remote)', () => {
  // Real git for the server and the test itself, but the FAKE terraform stays
  // on PATH: a bin dir holding only `terraform` shadows nothing else.
  let savedPath
  let savedGlobalConfig
  let savedNoSystem
  const realGit = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim()

  beforeAll(() => {
    savedPath = process.env.PATH
    savedGlobalConfig = process.env.GIT_CONFIG_GLOBAL
    savedNoSystem = process.env.GIT_CONFIG_NOSYSTEM
    const tfOnlyBin = path.join(base, 'tf-only-bin')
    fs.mkdirSync(tfOnlyBin)
    fs.copyFileSync(path.join(base, 'bin', 'terraform'), path.join(tfOnlyBin, 'terraform'))
    // Drop the shared fake bin dir (fake git included); keep only fake terraform.
    process.env.PATH = [path.join(tfOnlyBin), ...savedPath.split(path.delimiter).filter(d => d !== path.join(base, 'bin'))].join(path.delimiter)
    process.env.GIT_CONFIG_GLOBAL = path.join(base, 'empty-git-config')
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
  })

  afterAll(() => {
    process.env.PATH = savedPath
    if (savedGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGlobalConfig
    if (savedNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = savedNoSystem
  })

  it('blocks a branch checkout while a fake plan runs in the repo, then allows it after release', async () => {
    // Real local repository (no remote): two refs with different content in the
    // sibling Terraform directory.
    const repo = fs.mkdtempSync(path.join(root, 'shared-lock-realgit-'))
    realGit(repo, ['init', '-q'])
    realGit(repo, ['config', 'user.name', 'Test User'])
    realGit(repo, ['config', 'user.email', 'test@example.invalid'])
    fs.mkdirSync(path.join(repo, 'infra'))
    fs.writeFileSync(path.join(repo, 'infra', 'main.tf'), 'resource "a" "b" {}\n')
    realGit(repo, ['add', '.'])
    realGit(repo, ['commit', '-qm', 'first'])
    realGit(repo, ['branch', '-m', 'base']) // independent of the default branch name
    const headBefore = realGit(repo, ['rev-parse', 'HEAD'])
    realGit(repo, ['checkout', '-qb', 'other'])
    fs.writeFileSync(path.join(repo, 'infra', 'main.tf'), 'resource "c" "d" {}\n')
    realGit(repo, ['commit', '-qam', 'second'])
    realGit(repo, ['checkout', '-q', 'base'])

    const infra = path.join(repo, 'infra')
    execFileSync('mkfifo', [path.join(infra, '.plan-gate')])
    const plan = request(app).post('/api/tf/run').send({ command: 'plan', path: infra }).then(r => r)
    await waitForMarker(path.join(infra, '.plan-ready'))
    try {
      const res = await request(app).post('/api/git/branch').send({ path: repo, name: 'new-branch', from: 'other', switch: true })
      expect(res.status).toBe(409)
      // HEAD and file content are untouched while the plan is held.
      expect(realGit(repo, ['rev-parse', 'HEAD'])).toBe(headBefore)
      expect(fs.readFileSync(path.join(infra, 'main.tf'), 'utf-8')).toBe('resource "a" "b" {}\n')
    } finally {
      fs.writeFileSync(path.join(infra, '.plan-gate'), 'continue\n')
    }
    await plan

    // After the plan finishes, the same request succeeds and switches content.
    const done = await request(app).post('/api/git/branch').send({ path: repo, name: 'new-branch', from: 'other', switch: true })
    expect(done.status).toBe(200)
    expect(done.body).toEqual({ created: 'new-branch', switched: true })
    expect(realGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('new-branch')
    expect(fs.readFileSync(path.join(infra, 'main.tf'), 'utf-8')).toBe('resource "c" "d" {}\n')
  }, 20_000)
})

// --- Integrated terminal (/api/terminal/*) ----------------------------------
// The suite pins TERACODE_TERMINAL_TOKEN (see beforeAll); every request must
// also present a loopback Host header because supertest binds an ephemeral
// port. Stream tests drive the SSE endpoint over real sockets so viewers can
// disconnect mid-session.

describe('terminal (/api/terminal/*)', () => {
  const TERM_HOST = `localhost:${process.env.PORT || 3001}`
  // Read lazily: the file-level beforeAll pins this env var after module
  // evaluation, so a top-of-file const would capture undefined.
  let TOKEN = null
  let listener = null
  let port = null

  // All terminal requests must carry the loopback Host (supertest's own host
  // header names an ephemeral port and is rejected by design).
  const termReq = req => req.set('Host', TERM_HOST)
  const authedTerm = req => termReq(req).set('X-TerraCode-Token', TOKEN)

  // Minimal SSE client over a real socket: collects parsed data frames so tests
  // can wait for specific events and disconnect at will.
  class StreamClient {
    constructor(res, req) {
      this.req = req
      this.frames = []
      this.waiters = []
      let buf = ''
      res.on('data', chunk => {
        buf += chunk.toString()
        let sep
        while ((sep = buf.indexOf('\n\n')) !== -1) {
          const frame = buf.slice(0, sep)
          buf = buf.slice(sep + 2)
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data: ')) continue
            try {
              this.frames.push(JSON.parse(line.slice(6)))
            } catch {
              // malformed frame; ignore it
            }
          }
        }
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i]
          const frame = this.frames.find(f => f.type === w.type)
          if (!frame) continue
          this.waiters.splice(i, 1)
          clearTimeout(w.timer)
          w.resolve(frame)
        }
      })
    }

    static connect(streamPort, id) {
      return new Promise((resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port: streamPort, path: `/api/terminal/sessions/${id}/stream`, headers: { Host: TERM_HOST, 'X-TerraCode-Token': TOKEN } },
          res => resolve(new StreamClient(res, req)),
        )
        req.on('error', reject)
      })
    }

    waitFrame(type, timeoutMs = 5000) {
      const existing = this.frames.find(f => f.type === type)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const i = this.waiters.indexOf(entry)
          if (i !== -1) this.waiters.splice(i, 1)
          reject(new Error(`Timed out waiting for ${type} frame; got: ${JSON.stringify(this.frames.map(f => f.type))}`))
        }, timeoutMs)
        const entry = { type, timer, resolve }
        this.waiters.push(entry)
      })
    }

    close() {
      this.req.destroy()
    }
  }

  beforeAll(async () => {
    TOKEN = process.env.TERACODE_TERMINAL_TOKEN
    expect(TOKEN).toBeTruthy() // the file-level beforeAll must have pinned it
    listener = app.listen(0)
    await new Promise(resolve => listener.once('listening', resolve))
    port = listener.address().port
  })

  afterAll(async () => {
    if (listener !== null) await new Promise(resolve => listener.close(resolve))
  })

  const listSessions = async () => (await authedTerm(request(app).get('/api/terminal/sessions'))).body.sessions
  const closeAll = async () => {
    for (const s of await listSessions()) {
      if (s.state !== 'closed') await request(app).post(`/api/terminal/sessions/${s.id}/close`).set('Host', TERM_HOST).set('X-TerraCode-Token', TOKEN)
    }
    await vi.waitFor(async () => {
      const live = (await listSessions()).filter(s => s.state === 'starting' || s.state === 'running')
      expect(live).toHaveLength(0)
    }, { timeout: 5000 })
  }

  it('status reports availability without a token and validates origin/host', async () => {
    const res = await termReq(request(app).get('/api/terminal/status'))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ available: true, maxSessions: 4 })
    expect(res.headers['cache-control']).toBe('no-store')

    // An exact UI origin is fine; anything else — including "null" — is not.
    expect((await termReq(request(app).get('/api/terminal/status').set('Origin', 'http://localhost:5173'))).status).toBe(200)
    expect((await termReq(request(app).get('/api/terminal/status').set('Origin', 'http://evil.example'))).status).toBe(403)
    expect((await termReq(request(app).get('/api/terminal/status').set('Origin', 'null'))).status).toBe(403)
    // A non-loopback Host is rejected even without an Origin.
    expect((await request(app).get('/api/terminal/status').set('Host', `evil.example:${process.env.PORT || 3001}`)).status).toBe(403)
  })

  it('serves the instance token with no-store and rejects foreign hosts', async () => {
    const res = await termReq(request(app).get('/api/terminal/token'))
    expect(res.status).toBe(200)
    expect(res.body.token).toBe(TOKEN)
    expect(res.headers['cache-control']).toBe('no-store')
    expect((await request(app).get('/api/terminal/token').set('Host', `evil.example:${process.env.PORT || 3001}`)).status).toBe(403)
  })

  it('rejects unauthorized session operations before allocating anything', async () => {
    // No token / wrong token: 401, and no PTY may be created.
    expect((await termReq(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).status).toBe(401)
    expect((await termReq(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').set('X-TerraCode-Token', 'wrong').send({ path: root }))).status).toBe(401)
    // Every other operation requires the token too.
    const id = (await authedTerm(request(app).get('/api/terminal/sessions'))).body.sessions[0]?.id ?? 'a'.repeat(32)
    for (const [method, url] of [['GET', `/api/terminal/sessions/${id}/stream`], ['POST', `/api/terminal/sessions/${id}/input`], ['POST', `/api/terminal/sessions/${id}/resize`], ['POST', `/api/terminal/sessions/${id}/restart`], ['POST', `/api/terminal/sessions/${id}/close`]]) {
      const res = method === 'GET' ? await termReq(request(app).get(url)) : await termReq(request(app).post(url).set('Content-Type', 'application/json').send({}))
      expect(res.status).toBe(401)
    }
    // A permitted CORS preflight is answered without creating a session.
    const preflight = await request(app).options('/api/terminal/sessions')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-terracode-token')
    expect(preflight.status).toBe(204)
    expect((await listSessions()).length).toBe(0)
  })

  it('rejects bad origins and hosts on session operations', async () => {
    const body = { path: root }
    expect((await termReq(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').set('Origin', 'http://evil.example').send(body))).status).toBe(403)
    expect((await termReq(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').set('Origin', 'null').send(body))).status).toBe(403)
    expect((await request(app).post('/api/terminal/sessions').set('Host', `evil.example:${process.env.PORT || 3001}`).set('X-TerraCode-Token', TOKEN).set('Content-Type', 'application/json').send(body)).status).toBe(403)
    // Rejected requests must not have created a shell.
    expect((await listSessions()).length).toBe(0)
  })

  it('validates the starting directory before spawning a shell', async () => {
    const post = p => authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send(p))
    expect((await post({ path: '/etc' })).status).toBe(403) // outside every allowed root
    expect((await post({ path: path.join(root, 'link-dir') })).status).toBe(403) // symlink escaping the root
    expect((await post({ path: path.join(base, 'outside.txt') })).status).toBe(403)
    expect((await post({ path: path.join(root, 'missing-dir') })).status).toBe(404)
    expect((await post({ path: path.join(root, 'hello.txt') })).status).toBe(400) // not a directory
    expect((await post({})).status).toBe(400) // no path at all
    expect((await listSessions()).length).toBe(0)
  })

  it('creates a session and streams shell output to the viewer', async () => {
    const created = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
    expect(created.status).toBe(201)
    expect(created.body.id).toMatch(/^[a-f0-9]{32}$/) // 128-bit identifier
    expect(['starting', 'running']).toContain(created.body.state)
    expect(created.body.dir).toBe(fs.realpathSync(root))

    const stream = await StreamClient.connect(port, created.body.id)
    try {
      const hello = await stream.waitFrame('hello')
      expect(hello.dir).toBe(fs.realpathSync(root))
      const input = await authedTerm(request(app).post(`/api/terminal/sessions/${created.body.id}/input`).set('Content-Type', 'application/json').send({ data: 'echo tc-smoke-42\n' }))
      expect(input.status).toBe(200)
      expect(input.body.ok).toBe(true)
      // The prompt may arrive first and command output may span several frames.
      await vi.waitFor(() => {
        const text = stream.frames.filter(frame => frame.type === 'data').map(frame => frame.text).join('')
        expect(text).toContain('tc-smoke-42')
      }, { timeout: 5000 })
    } finally {
      stream.close()
    }
    // The viewer disconnected: the session must be terminated, not kept alive.
    let state = null
    for (let i = 0; i < 50 && state === null; i++) {
      const s = (await listSessions()).find(x => x.id === created.body.id)
      if (s.state === 'closed') state = s
      else await new Promise(r => setTimeout(r, 100))
    }
    expect(state).not.toBeNull()
    expect(state.closeReason).toBe('viewer-disconnect')
  })

  it('validates resize dimensions and input type/size', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    const stream = await StreamClient.connect(port, created.id) // keep it alive while probing
    try {
      const resize = b => authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/resize`).set('Content-Type', 'application/json').send(b))
      expect((await resize({ cols: 100, rows: 30 })).status).toBe(200)
      expect((await resize({ cols: 0, rows: 30 })).status).toBe(400)
      expect((await resize({ cols: 100, rows: -5 })).status).toBe(400)
      expect((await resize({ cols: 'x', rows: 30 })).status).toBe(400)
      expect((await resize({ cols: 9999, rows: 30 })).status).toBe(400)

      const input = b => authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json').send(b))
      expect((await input({ data: 123 })).status).toBe(400) // not a string
      expect((await input({})).status).toBe(400) // missing field
      expect((await input({ data: 'a'.repeat(300 * 1024) })).status).toBe(400) // over the per-request cap
    } finally {
      stream.close()
    }
    await closeAll()
  })

  it('kills background children when a session closes', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    const stream = await StreamClient.connect(port, created.id)
    let childPid = 0 // declared outside the try so the post-close assertions can use it
    try {
      // Start a background child in the shell; it outlives the shell itself.
      await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json')
        .send({ data: `sleep 30 & echo $! > ${root}/.term-child.pid.tmp && mv ${root}/.term-child.pid.tmp ${root}/.term-child.pid\n` }))
      await waitForMarker(path.join(root, '.term-child.pid'))
      childPid = Number(fs.readFileSync(path.join(root, '.term-child.pid'), 'utf-8').trim())
      expect(childPid).toBeGreaterThan(0) // the marker held a real pid
      expect(() => process.kill(childPid, 0)).not.toThrow() // alive while the session runs

      const closed = await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/close`))
      expect(closed.status).toBe(200)
    } finally {
      stream.close()
    }
    expect(childPid).toBeGreaterThan(0) // guard: the check below is meaningful, not a scope accident
    // SIGHUP first, SIGKILL to the whole session after a grace period. Only
    // ESRCH proves the process is gone; any other error (EPERM, …) must fail
    // the test instead of masquerading as success.
    let gone = false
    for (let i = 0; i < 60 && !gone; i++) {
      try {
        process.kill(childPid, 0)
      } catch (err) {
        if (err.code === 'ESRCH') gone = true
        else throw err
      }
      if (!gone) await new Promise(r => setTimeout(r, 100))
    }
    expect(gone).toBe(true) // the background child must not outlive the terminal
    fs.rmSync(path.join(root, '.term-child.pid'), { force: true })
  })

  it('reports the exit status when the shell exits on its own', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    const stream = await StreamClient.connect(port, created.id)
    try {
      await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json').send({ data: 'exit\n' }))
      const exitFrame = await stream.waitFrame('exit')
      expect(exitFrame.status).toBe(0)

      const s = (await listSessions()).find(x => x.id === created.id)
      expect(s.state).toBe('exited')
      expect(s.exitStatus).toBe(0)
      // Operations on a dead session are rejected with 409.
      expect((await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json').send({ data: 'x\n' }))).status).toBe(409)
      expect((await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/resize`).set('Content-Type', 'application/json').send({ cols: 80, rows: 24 }))).status).toBe(409)
    } finally {
      stream.close()
    }

    // An explicit restart brings a fresh shell back in the same bound directory.
    const restarted = await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/restart`))
    expect(restarted.status).toBe(200)
    let running = false
    for (let i = 0; i < 50 && !running; i++) {
      const s = (await listSessions()).find(x => x.id === created.id)
      if (s.state === 'running') running = true
      else await new Promise(r => setTimeout(r, 100))
    }
    expect(running).toBe(true)
    const stream2 = await StreamClient.connect(port, created.id)
    try {
      await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json').send({ data: 'echo tc-restart-7\n' }))
      expect((await stream2.waitFrame('data')).text).toContain('tc-restart-7')
    } finally {
      stream2.close()
    }
    await closeAll()
  })

  it('rejects restarting closed sessions and unknown or malformed ids', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    await new Promise(r => setTimeout(r, 300)) // let it reach running
    await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/close`))
    expect((await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/restart`))).status).toBe(409)

    const unknown = 'f'.repeat(32)
    expect((await authedTerm(request(app).get(`/api/terminal/sessions/${unknown}/stream`))).status).toBe(404)
    for (const op of ['input', 'resize', 'restart', 'close']) {
      expect((await authedTerm(request(app).post(`/api/terminal/sessions/${unknown}/${op}`).set('Content-Type', 'application/json').send({}))).status).toBe(404)
    }
    for (const op of ['stream', 'input', 'resize', 'restart', 'close']) {
      const res = op === 'stream' ? await authedTerm(request(app).get('/api/terminal/sessions/not-a-hex-id/stream')) : await authedTerm(request(app).post(`/api/terminal/sessions/not-a-hex-id/${op}`).set('Content-Type', 'application/json').send({}))
      expect(res.status).toBe(400)
    }
  })

  it('enforces the four-session limit and frees slots on close', async () => {
    await closeAll()
    const ids = []
    for (let i = 0; i < 4; i++) {
      const res = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
      expect(res.status).toBe(201)
      ids.push(res.body.id)
    }
    const fifth = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
    expect(fifth.status).toBe(409)
    expect(fifth.body.error).toContain('Session limit')

    // Closing finalizes asynchronously; wait until the slot is actually free.
    await authedTerm(request(app).post(`/api/terminal/sessions/${ids[0]}/close`))
    await vi.waitFor(async () => {
      const closed = (await listSessions()).find(s => s.id === ids[0])
      expect(closed?.state).toBe('closed')
    }, { timeout: 5000 })
    const sixth = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
    expect(sixth.status).toBe(201)
    await closeAll()
  })

  it('rejects a restart when every session slot is occupied', async () => {
    await closeAll()
    const ids = []
    for (let i = 0; i < 3; i++) {
      const res = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
      expect(res.status).toBe(201)
      ids.push(res.body.id)
    }
    // A fourth session that exits on its own, leaving a finished record.
    const exited = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    const stream = await StreamClient.connect(port, exited.id)
    try {
      await authedTerm(request(app).post(`/api/terminal/sessions/${exited.id}/input`).set('Content-Type', 'application/json').send({ data: 'exit\n' }))
      await stream.waitFrame('exit')
    } finally {
      stream.close()
    }

    // Fill the last slot with a live session: four live plus one finished record.
    const fourth = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
    expect(fourth.status).toBe(201)

    // Restarting the finished session would exceed the live cap → 409.
    const rejected = await authedTerm(request(app).post(`/api/terminal/sessions/${exited.id}/restart`))
    expect(rejected.status).toBe(409)
    expect(rejected.body.error).toContain('Session limit')

    // Closing one live session frees a slot; the restart now succeeds. The
    // closed shell finalizes asynchronously on its exit event, so wait for the
    // slot to actually be free before restarting.
    await authedTerm(request(app).post(`/api/terminal/sessions/${ids[0]}/close`))
    for (let i = 0; i < 100; i++) {
      const a = (await listSessions()).find(x => x.id === ids[0])
      if (!a || a.state === 'closed') break
      await new Promise(r => setTimeout(r, 50))
    }
    const restarted = await authedTerm(request(app).post(`/api/terminal/sessions/${exited.id}/restart`))
    expect(restarted.status).toBe(200) // restart reuses the record, so it answers 200 like other session ops
    expect(restarted.body.state).toBe('starting')
    await closeAll()
  })

  it('closes sessions that never acquire a viewer within the timeout', async () => {
    process.env.TERMINAL_VIEWER_TIMEOUT_MS = '800'
    try {
      const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
      let state = null
      for (let i = 0; i < 50 && state === null; i++) {
        const s = (await listSessions()).find(x => x.id === created.id)
        if (s.state === 'closed') state = s
        else await new Promise(r => setTimeout(r, 100))
      }
      expect(state).not.toBeNull()
      expect(state.closeReason).toBe('timeout')
    } finally {
      delete process.env.TERMINAL_VIEWER_TIMEOUT_MS
    }
  })

  it('preserves user startup variables and strips the app token from shell env', async () => {
    const dumpFile = path.join(root, '.term-env-dump')
    fs.rmSync(dumpFile, { force: true })
    const fakeShell = path.join(base, 'fake-terminal-shell.sh')
    // Write-then-rename so the marker file only appears once fully written —
    // a plain `env > file` creates it empty first and races the reader.
    fs.writeFileSync(fakeShell, `#!/bin/bash\nenv > ${dumpFile}.tmp && mv ${dumpFile}.tmp ${dumpFile}\nsleep 30\n`)
    fs.chmodSync(fakeShell, 0o755)

    process.env.TERMINAL_SHELL = fakeShell
    process.env.MIRAGE_TEST_VAR = 'mirage-value' // an intentionally supplied startup variable
    try {
      const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
      await waitForMarker(dumpFile)
      const envDump = fs.readFileSync(dumpFile, 'utf-8')
      expect(envDump).toContain('MIRAGE_TEST_VAR=mirage-value') // startup variables pass through untouched
      expect(envDump).not.toContain('TERACODE_TERMINAL_TOKEN') // the app secret never reaches a shell
      await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/close`))
    } finally {
      delete process.env.TERMINAL_SHELL
      delete process.env.MIRAGE_TEST_VAR
      fs.rmSync(dumpFile, { force: true })
      fs.rmSync(`${dumpFile}.tmp`, { force: true })
      fs.rmSync(fakeShell, { force: true })
    }
  })

  it('injects cloud credentials for active sessions into new shells', async () => {
    // The earlier suites deleted their stores, so this creates a fresh one.
    // Create leaves the store unlocked; logging in through the fake CLI then
    // activates an AWS session, exactly like the UI login flow.
    const created = await request(app).post('/api/cloud/credentials').send({ action: 'create', passphrase: 'terminal-creds-pass', credentials: { aws: { accessKeyId: 'AKIATERMINAL01', secretAccessKey: 'term-secret-key', sessionToken: '', region: '' } } })
    expect(created.status).toBe(200)
    const login = await request(app).post('/api/cloud/login').send({ provider: 'aws' })
    expect(login.status).toBe(200)

    const dumpFile = path.join(root, '.term-cred-dump')
    fs.rmSync(dumpFile, { force: true })
    const fakeShell = path.join(base, 'fake-terminal-shell-creds.sh')
    // Write-then-rename so the marker file only appears once fully written.
    fs.writeFileSync(fakeShell, `#!/bin/bash\nenv > ${dumpFile}.tmp && mv ${dumpFile}.tmp ${dumpFile}\nsleep 30\n`)
    fs.chmodSync(fakeShell, 0o755)

    process.env.TERMINAL_SHELL = fakeShell
    try {
      const session = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
      await waitForMarker(dumpFile)
      const envDump = fs.readFileSync(dumpFile, 'utf-8')
      expect(envDump).toContain('AWS_ACCESS_KEY_ID=AKIATERMINAL01') // same credentials as button-triggered runs
      expect(envDump).toContain('AWS_SECRET_ACCESS_KEY=term-secret-key')
      expect(envDump).not.toContain('TERACODE_TERMINAL_TOKEN') // the app secret is still stripped
      await authedTerm(request(app).post(`/api/terminal/sessions/${session.id}/close`))
    } finally {
      delete process.env.TERMINAL_SHELL
      fs.rmSync(dumpFile, { force: true })
      fs.rmSync(`${dumpFile}.tmp`, { force: true })
      fs.rmSync(fakeShell, { force: true })
      // Deleting the store also clears the in-memory unlock and sessions, so
      // later tests see a clean credential state.
      await request(app).post('/api/cloud/credentials').send({ action: 'delete', passphrase: 'terminal-creds-pass' })
    }
  })

  it('reports an actionable message when node-pty is missing or unsupported', async () => {
    // The loader seam is reached through serverModule so the test manipulates
    // the exact terminal.cjs instance the app uses (a direct import of
    // ./terminal.cjs can resolve to a different module under vitest).
    const setPtyLoaderForTests = serverModule.setPtyLoaderForTests
    expect(typeof setPtyLoaderForTests).toBe('function')
    try {
      setPtyLoaderForTests(() => {
        throw Object.assign(new Error("Cannot find module 'node-pty'"), { code: 'MODULE_NOT_FOUND' })
      })

      const status = await termReq(request(app).get('/api/terminal/status'))
      expect(status.status).toBe(200)
      expect(status.body.available).toBe(false)
      expect(status.body.reason).toContain('node-pty')

      // Creation fails with 503 and an actionable message — no PTY allocated.
      const created = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
      expect(created.status).toBe(503)
      expect(created.body.error).toContain('node-pty')
    } finally {
      setPtyLoaderForTests(null) // restore the real require-based loader
    }
  })

  it('disables the whole feature with TERMINAL_DISABLE=1', async () => {
    process.env.TERMINAL_DISABLE = '1'
    try {
      const status = await termReq(request(app).get('/api/terminal/status'))
      expect(status.body.available).toBe(false)
      expect(status.body.reason).toContain('TERMINAL_DISABLE')
      const created = await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))
      expect(created.status).toBe(503)
    } finally {
      delete process.env.TERMINAL_DISABLE
    }
  })

  it('releases every session on application shutdown', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    await new Promise(r => setTimeout(r, 300)) // let it reach running
    await serverModule.stopTerminals()
    // Shutdown finalizes on the PTY exit event (kill is asynchronous), so poll
    // for the observable closed state instead of asserting synchronously.
    let s = null
    for (let i = 0; i < 100 && s === null; i++) {
      const found = (await listSessions()).find(x => x.id === created.id)
      if (found.state === 'closed') s = found
      else await new Promise(r => setTimeout(r, 50))
    }
    expect(s).not.toBeNull()
    expect(s.closeReason).toBe('shutdown')
  })

  it('removes a background child that ignores SIGHUP on shutdown', async () => {
    const created = (await authedTerm(request(app).post('/api/terminal/sessions').set('Content-Type', 'application/json').send({ path: root }))).body
    const stream = await StreamClient.connect(port, created.id)
    let childPid = 0 // declared outside the try so the post-shutdown assertions can use it
    try {
      // A subshell that ignores SIGHUP and idles: SIGHUP alone cannot kill it,
      // so its death proves shutdown completed the SIGKILL escalation.
      await authedTerm(request(app).post(`/api/terminal/sessions/${created.id}/input`).set('Content-Type', 'application/json')
        .send({ data: `(trap '' HUP; sleep 30) & echo $! > ${root}/.term-hup-child.pid.tmp && mv ${root}/.term-hup-child.pid.tmp ${root}/.term-hup-child.pid\n` }))
      await waitForMarker(path.join(root, '.term-hup-child.pid'))
      childPid = Number(fs.readFileSync(path.join(root, '.term-hup-child.pid'), 'utf-8').trim())
      expect(childPid).toBeGreaterThan(0) // the marker held a real pid
      expect(() => process.kill(childPid, 0)).not.toThrow() // alive while the session runs
    } finally {
      stream.close()
    }
    expect(childPid).toBeGreaterThan(0) // guard: the check below is meaningful, not a scope accident

    await serverModule.stopTerminals() // resolves only after SIGHUP→SIGKILL completed

    let gone = false
    for (let i = 0; i < 60 && !gone; i++) {
      try {
        process.kill(childPid, 0)
      } catch (err) {
        if (err.code === 'ESRCH') gone = true
        else throw err // only ESRCH proves the child is gone
      }
      if (!gone) await new Promise(r => setTimeout(r, 100))
    }
    expect(gone).toBe(true) // a SIGHUP-ignoring child must not outlive shutdown
    fs.rmSync(path.join(root, '.term-hup-child.pid'), { force: true })
  })
})

describe('terminal cleanup before server exit (isolated process)', () => {
  // These spawn a real `node server.cjs` with its own temp root and port, then
  // send SIGTERM — proving the process does not exit until the SIGHUP→SIGKILL
  // escalation has reaped children that ignore SIGHUP. The in-process tests
  // above exercise stopTerminals() directly; only a real signal handler plus
  // process.exit can prove cleanup completes before the interpreter goes away.

  const repoRoot = path.dirname(new URL(import.meta.url).pathname)

  const freePort = () => new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })

  async function startServer() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terracode-shutdown-'))
    const port = await freePort()
    const child = spawn(process.execPath, [path.join(repoRoot, 'server.cjs')], {
      cwd: repoRoot,
      env: {
        ...process.env,
        BASE_DIR: dir,
        TF_CODE_CRED_DIR: path.join(dir, 'credentials'),
        WATCH_FILES: '0',
        TFENV_DISABLE: '1',
        HOST: '127.0.0.1',
        PORT: String(port),
        TERMINAL_VIEWER_TIMEOUT_MS: '60000' // sessions must outlive the test setup
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let log = ''
    child.stderr.on('data', d => { log += d })
    const url = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('test server exited early: ' + log)
      try {
        const res = await fetch(`${url}/api/terminal/status`)
        if (res.ok) return { child, dir, url }
      } catch {
        // not listening yet
      }
      await new Promise(r => setTimeout(r, 100))
    }
    child.kill('SIGKILL')
    throw new Error('test server did not become ready: ' + log)
  }

  async function spawnHupChild(url, token, dir) {
    const createdRes = await fetch(`${url}/api/terminal/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TerraCode-Token': token }, body: JSON.stringify({ path: dir })
    })
    expect(createdRes.status).toBe(201)
    const created = await createdRes.json()
    // A subshell that ignores SIGHUP and idles: SIGHUP alone cannot kill it, so
    // its death proves the SIGKILL escalation ran. (sleep 30 keeps it alive well
    // past the assertion window if cleanup failed — no natural expiry false pass.)
    // Publish the PID atomically so the readiness marker cannot appear empty.
    const inputRes = await fetch(`${url}/api/terminal/sessions/${created.id}/input`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TerraCode-Token': token }, body: JSON.stringify({ data: `(trap '' HUP; sleep 30) & echo $! > ${dir}/.hup-child.pid.tmp && mv ${dir}/.hup-child.pid.tmp ${dir}/.hup-child.pid\n` })
    })
    expect(inputRes.status).toBe(200)
    await waitForMarker(path.join(dir, '.hup-child.pid'))
    const pid = Number(fs.readFileSync(path.join(dir, '.hup-child.pid'), 'utf-8').trim())
    expect(pid).toBeGreaterThan(0) // the marker held a real pid
    return { id: created.id, pid }
  }

  async function assertGone(pid) {
    let gone = false
    for (let i = 0; i < 100 && !gone; i++) {
      try {
        process.kill(pid, 0)
      } catch (err) {
        if (err.code === 'ESRCH') gone = true // only ESRCH proves the child is gone
        else throw err
      }
      if (!gone) await new Promise(r => setTimeout(r, 100))
    }
    expect(gone).toBe(true)
  }

  async function stopAndExpectExit(child) {
    child.kill('SIGTERM')
    const [code] = await once(child, 'exit')
    expect(code).toBe(143) // the SIGTERM handler ran and exited cleanly after cleanup
  }

  it('reaps a SIGHUP-ignoring child of an exited shell before exiting', async () => {
    const srv = await startServer()
    let pid = 0
    try {
      const token = (await (await fetch(`${srv.url}/api/terminal/token`)).json()).token
      const session = await spawnHupChild(srv.url, token, srv.dir)
      pid = session.pid

      // Let the shell exit on its own; the child keeps running in the same session.
      const inputRes = await fetch(`${srv.url}/api/terminal/sessions/${session.id}/input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-TerraCode-Token': token }, body: JSON.stringify({ data: 'exit\n' })
      })
      expect(inputRes.status).toBe(200)
      const exited = await waitForSessionState(srv, token, session.id, 'exited')
      expect(exited).toBe(true)

      await stopAndExpectExit(srv.child) // must not exit before the escalation completes
      await assertGone(pid) // cleanup completed before server exit
    } finally {
      if (srv.child.exitCode === null && srv.child.signalCode === null) srv.child.kill('SIGKILL')
      fs.rmSync(srv.dir, { recursive: true, force: true })
    }
  })

  it('reaps a SIGHUP-ignoring child when shutdown follows an immediate close', async () => {
    const srv = await startServer()
    let pid = 0
    try {
      const token = (await (await fetch(`${srv.url}/api/terminal/token`)).json()).token
      const session = await spawnHupChild(srv.url, token, srv.dir)
      pid = session.pid

      // Close and shut down back-to-back: the escalation scheduled by close is
      // still in flight when SIGTERM arrives.
      const closed = await fetch(`${srv.url}/api/terminal/sessions/${session.id}/close`, { method: 'POST', headers: { 'X-TerraCode-Token': token } })
      expect(closed.status).toBe(200)
      await stopAndExpectExit(srv.child)
      await assertGone(pid) // the in-flight escalation must have completed before exit
    } finally {
      if (srv.child.exitCode === null && srv.child.signalCode === null) srv.child.kill('SIGKILL')
      fs.rmSync(srv.dir, { recursive: true, force: true })
    }
  })

  async function waitForSessionState(srv, token, id, state) {
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`${srv.url}/api/terminal/sessions`, { headers: { 'X-TerraCode-Token': token } })
      const body = await res.json()
      const found = body.sessions.find(x => x.id === id)
      if (found && found.state === state) return true
      await new Promise(r => setTimeout(r, 100))
    }
    return false
  }
})
