# Workspace manifest

This folder says what every file in the content store next to it is called and
where it was filed. The content store keeps file contents under their SHA-256
and nothing else; names, folders, notes, links and tasks are in the workspace
database. If that database is lost or cannot be opened, this folder is enough
to get the files back with their names and folders. No Canvas software is
needed for that.

## Restore

With Node.js 18 or newer:

```sh
node restore.mjs --out /path/to/restored
```

The script takes the newest snapshot that reads to its end, applies the
journals written after it, and writes every document under
`<out>/<tree>/<folder>/<name>`. Blobs are hard-linked when the output is on the
same filesystem as the store (no extra space) and copied otherwise; `--copy`
always copies. Notes are written as Markdown, links as `.url` files, tasks and
everything else as JSON. Documents that are in no directory tree go to
`<out>/_unfiled/`. `restore-report.json` lists what could not be restored and
where those files were kept.

`node restore.mjs --help` lists the options: `--store` and `--manifest` when the
folders are somewhere else, `--tree` to restore one tree, `--verify` to hash
every blob, `--list` to print the checksum, size and path of every document.
`--list` reads the manifest only, so it also works on a manifest that was
downloaded without its blobs.

If this folder came from an S3 bucket, download the bucket prefix first (for
example `aws s3 sync s3://bucket/prefix ./store`) and run the script from
`./store/manifest/`.

## Files

| File | Holds |
|---|---|
| `snapshot-<id>.jsonl.gz` | the whole workspace at one time, gzip, one JSON object per line |
| `journal-<id>.jsonl` | every change since snapshot `<id>` was started, one JSON object per line |
| `restore.mjs` | the restore script |

`<id>` is a UTC time (`20261206T101500.123Z`), so names sort by age. To read a
workspace as it is now, take the newest complete snapshot and then every
journal with the same or a later id, in order. A later line for the same
document replaces an earlier one. Buckets hold snapshots only.

## Lines

A snapshot starts with a `manifest` line and ends with an `end` line that
carries the counts; a snapshot without an `end` line is cut short.

| `type` | Meaning |
|---|---|
| `manifest` | format version, snapshot id, the workspace, the content stores |
| `tree` | a tree: `name` and `kind` (`directory` has folders, `context` has layers) |
| `folder` | a path of a tree, with its label, colour and other settings in `node` |
| `document` | one document, see below |
| `deleted` | journal only: document `id` was removed |
| `stale` | journal only: the snapshot and the journal no longer describe everything, `reason` says why (see below) |
| `end` | counts of trees, folders and documents |

A `document` line:

| Field | Meaning |
|---|---|
| `id`, `schema` | the document's id and kind (`data/schema/file`, `data/schema/note`, ...) |
| `name` | the file name it is shown under |
| `sha256`, `size`, `mime` | present when the document's content is a blob |
| `stores` | the content stores that hold the blob; empty when it was only ever kept somewhere else |
| `placements` | per tree: `tree`, `type`, `paths`, and for a context tree its `layers` |
| `document` | the stored document: `data`, `metadata`, `locations`, `checksumArray`, relations in `data.relations` |

A blob with SHA-256 `aabbcc...` is the file `aa/bb/aabbcc...`, in a local store
and in a bucket alike.

Moving, renaming or removing a folder changes the path of every document under
it without changing those documents, so the journal records a `stale` line with
the tree event as its `reason` instead of rewriting them. Until the next
snapshot such documents are listed at their earlier path. A `stale` line with
the reason `manifest.resumed` says the manifest was turned off for a while:
what changed in that time is in no journal. The next snapshot describes
everything again. When that is written depends on the settings of the
workspace: within minutes, at the next scheduled time, or when someone asks
for it.

## By hand

```sh
# Where is a file, and under which checksum?
zcat snapshot-*.jsonl.gz | jq -c 'select(.type == "document" and (.name | test("invoice"; "i"))) | {name, sha256, placements}'

# Every file of one folder
zcat snapshot-*.jsonl.gz | jq -r 'select(.type == "document" and (.placements[]? | select(.tree == "directory") | .paths[] | startswith("/Accounting"))) | [.sha256, .name] | @tsv'

# The text of every note
zcat snapshot-*.jsonl.gz | jq -r 'select(.schema == "data/schema/note") | .document.data.content'
```
