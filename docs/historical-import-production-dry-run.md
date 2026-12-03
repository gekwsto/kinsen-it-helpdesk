# Historical import — production READ-ONLY dry run

Runs the historical-import dry run (`scripts/historical-import/project-list-dry-run.ts`)
against the production database.

**It never:**

- deploys, builds, pulls or installs anything;
- touches a running container;
- opens a PostgreSQL port or changes credentials;
- runs migrations;
- updates the manifest;
- imports data.

**Scripts**

| Where | Script | What it does |
|---|---|---|
| Mac | `scripts/historical-import/production-dry-run-package.sh` | Builds the transfer package outside the repo. |
| Ubuntu | `production-dry-run-server.sh` (inside the package) | Runs every check and the dry run. |

Both scripts use `set -euo pipefail` and **fail closed**: any failed check
aborts the run.

## What the server script guarantees

1. **Package integrity.** `SHA256SUMS` is verified, and the output directory
   must be empty.
2. **Host prerequisites.** `perl`, `sed`, `find`, `shred` and `sha256sum` are
   present. Docker is usable and supports `--pull`.
3. **Local image only.** The image is the **ID** (`sha256:…`) of the running
   `kinsen-helpdesk` container, and `docker image inspect` must find it locally.
   Every `docker run` uses `--pull never`. Nothing is built, pulled or
   installed.
4. **Network.** `kinsen-helpdesk-db` must be on exactly one network, and the app
   container must be on that same network.
5. **Runtime check** (inside the image, `--network none`). Node 22,
   `@prisma/client` 6.x and `exceljs` 4.x must be present and loadable.
6. **Prisma client compatibility.** The generated client inside the image must
   contain every model and field the tool queries.
7. **Credentials.** The connection string is copied from the app container's
   configuration into a mode-600 file and passed with `--env-file`.
   - Host and database name must equal `kinsen-helpdesk-db` and the name you
     pass as the argument.
   - The connection string is never printed.
   - All tool output goes through a redaction filter that masks connection
     strings and the literal password, raw and URL-decoded.
8. **Preflight** (read-only transaction, no data rows read). Only the
   structures **this tool reads** can block:
   - `User`, `Department`, `ProjectStatusDefinition`
   - `Project` (`id`, `title`, `projectRequestId`)
   - `ProjectRequest` (`id`, `title`, `externalSourceId`, `source`, `status`,
     `historicalImportFingerprint`)

   Reported separately, never blocking:
   - structures only the later import needs;
   - repository migrations not yet applied (`repositoryMigrationsNotApplied`);
   - applied migrations that are not in the repository.

   No deployment and no unrelated migration is needed to run the dry run.
9. **No dry run after a failed preflight.** The tool's own exit status is
   checked (`PIPESTATUS`, not `tee`'s), and so is its explicit
   `PREFLIGHT PASSED` confirmation.
10. **Dry run** in the same database-enforced `SET TRANSACTION READ ONLY` mode.
    PostgreSQL rejects any write (SQLSTATE 25006).
11. **After the run:**
    - The running containers are unchanged: same ID, start time and restart
      count.
    - The temporary container is gone.
    - No connection string and no password appears in any output file.
12. **Cleanup trap** on `EXIT`, `INT`, `TERM` and `HUP`. The credentials file is
    shredded and removed on success, failure and interruption, and a still
    running temporary container is stopped. Exit codes: 130 after Ctrl-C, 143
    after SIGTERM.

Replace `<user>@<server>` below. If your server account is not in the `docker`
group, use the `sudo` variants. `$(id -u)` still expands to your user, so the
reports stay owned by you.

---

## Mac — step 1: build the package

```bash
cd /Users/pavloschatzisavvas/Documents/pythonProjects/kinsen-it-helpdesk
bash scripts/historical-import/production-dry-run-package.sh \
  "$HOME/Downloads/ProjectList_ 03-12-2026 (11 01).xlsx" \
  e86afd51bc9f9979dfbf11ca4de23906558c37110ade980055c2006c1fcd9253 \
  "$HOME/kinsen-hi-dryrun-20261203"
```

This checks the workbook against the expected SHA-256. If it differs, the
script stops. It then:

- builds the tool bundle and rejects any unexpected runtime `require`;
- copies the workbook byte-for-byte and verifies the copy;
- adds the manifest (read-only input), the repository migration list and the
  server script;
- writes `SHA256SUMS`;
- refuses any credential-bearing connection string.

**Write down the printed `Archive sha256`.**

## Mac — step 2: transfer over SSH

```bash
scp -p "$HOME/kinsen-hi-dryrun-20261203.tgz" <user>@<server>:~/
```

## Ubuntu server — step 3: verify the archive and unpack

Paste the archive SHA-256 from step 1 in place of `<ARCHIVE_SHA256>`:

```bash
bash -c 'set -euo pipefail; umask 077; cd ~
  echo "<ARCHIVE_SHA256>  kinsen-hi-dryrun-20261203.tgz" | sha256sum -c -
  [ ! -e kinsen-hi-dryrun-20261203 ] || { echo "ABORT: ~/kinsen-hi-dryrun-20261203 already exists"; exit 1; }
  tar --no-same-owner --no-same-permissions -xzf kinsen-hi-dryrun-20261203.tgz
  [ "$(find kinsen-hi-dryrun-20261203 ! -user "$(id -u)" | wc -l)" -eq 0 ] || { echo "ABORT: extracted files not owned by $(id -un)"; exit 1; }
  echo "unpacked"'
```

**Ownership (macOS UID 501).** The archive records owner `0:0` (the
package script refuses anything else), and `--no-same-owner` makes every
extracted file belong to the account that extracts it, even under `sudo`.
The check above aborts if any file ends up with a different owner.

## Ubuntu server — step 4: run (checks, preflight, dry run)

```bash
cd ~/kinsen-hi-dryrun-20261203 && bash ./production-dry-run-server.sh kinsen_helpdesk; echo "exit status: $?"
```

`sudo` variant:

```bash
cd ~/kinsen-hi-dryrun-20261203 && DOCKER="sudo docker" bash ./production-dry-run-server.sh kinsen_helpdesk; echo "exit status: $?"
```

- **Exit status 0** means every check passed. The reports are in
  `~/kinsen-hi-dryrun-20261203/out/`.
- **Any other exit status:** read the `ABORT:` line. The credentials file has
  already been removed.
- **To re-run after fixing the cause,** empty the output directory first:
  `rm -rf ~/kinsen-hi-dryrun-20261203/out`.

## Mac — step 5: retrieve the reports (outside the repository)

```bash
bash -c 'set -euo pipefail; umask 077
  mkdir -p "$HOME/kinsen-hi-dryrun-reports"
  [ ! -e "$HOME/kinsen-hi-dryrun-reports/20261203" ] || { echo "ABORT: target exists"; exit 1; }
  scp -rp <user>@<server>:kinsen-hi-dryrun-20261203/out "$HOME/kinsen-hi-dryrun-reports/20261203"
  ls -l "$HOME/kinsen-hi-dryrun-reports/20261203"'
```

The folder contains:

- `dry-run.json` and `dry-run.md` — the reports;
- `preflight.log` and `run.log` — the console output;
- `containers-before.txt` and `containers-after.txt` — the container identity
  check.

## Ubuntu server — step 6: clean up

```bash
bash -c 'set -euo pipefail; cd ~
  D="${DOCKER:-docker}"
  [ -z "$($D ps -aq --filter "name=^/kinsen-hi-dryrun$")" ] || { echo "ABORT: temporary container still exists"; exit 1; }
  [ ! -e kinsen-hi-dryrun-20261203/secrets ] || { echo "ABORT: credentials directory still present"; exit 1; }
  find kinsen-hi-dryrun-20261203 -type f -exec shred -u {} +
  shred -u kinsen-hi-dryrun-20261203.tgz
  rm -rf kinsen-hi-dryrun-20261203
  if ls -d kinsen-hi-dryrun-20261203* >/dev/null 2>&1; then echo "ABORT: leftovers remain"; exit 1; fi
  echo "server cleanup complete"'
```

For the `sudo` variant, prefix with `DOCKER="sudo docker"`. No image was pulled
or built, so there are no images to remove. `shred` is best-effort on
journaling filesystems and SSDs; the files are removed either way.

## Mac — step 7: clean up

```bash
rm -rf "$HOME/kinsen-hi-dryrun-20261203" "$HOME/kinsen-hi-dryrun-20261203.tgz" && echo "local package removed"
```

Keep `~/kinsen-hi-dryrun-reports/` outside the repository. It contains business
data and must never be committed.
