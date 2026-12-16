# Release stages (dev / int / prd)

The Docker image is published to `ghcr.io/<owner>/grafana-alerts-dashboard`.
Three moving tags select what each stage runs:

| Stage | Image tag | How it is updated |
|---|---|---|
| dev | `dev-latest` | **Automatic**: push the git tag `dev-latest` |
| int | `int-latest` | **Automatic**: push the git tag `int-latest` |
| prd | `prd-latest` | **Manual**: run the "Promote image to prd-latest" workflow |

Every build also gets an immutable `sha-<commit>` tag, so you can always see (and
roll back to) exactly what a stage was running.

Version tags (`v2.3.0`, ...) keep working as before: they build an image tagged
`2.3.0`, `2.3`, `2` and `latest`, and create a GitHub release.

## dev and int: move the git tag

The tag is moved to the commit you want to deploy; GitHub Actions builds that
commit and pushes the image with the same name as the tag.

```bash
# deploy the current main to dev
git fetch origin
git tag -f dev-latest origin/main
git push -f origin dev-latest

# deploy to int (same idea)
git tag -f int-latest origin/main
git push -f origin int-latest
```

Any branch or commit works, e.g. `git tag -f dev-latest my-feature-branch` to try
a branch on dev. Follow the run under *Actions → Build and Push Docker Image*.
If the tag is pushed again while a build is still running, the older build is
cancelled and the newest one wins.

Creating a GitHub release with the tag `dev-latest` or `int-latest` in the UI has
the same effect, since that also pushes the tag.

## prd: manual promotion

Production is never built by a tag push. Instead an image that already exists is
re-tagged, so prd runs exactly what was tested on int:

1. *Actions → Promote image to prd-latest → Run workflow*
2. Leave `source_tag` as `int-latest`, or enter another existing tag
   (`2.3.0`, `sha-abc1234`, ...).

Nothing is rebuilt; the workflow fails without changing anything if the source tag
does not exist. The run summary shows the source and the resulting digest.

**Rollback:** run the workflow again with an earlier `sha-...` or version tag as
`source_tag`.

**Approval gate (optional):** the job uses the GitHub environment `production`.
Add *Required reviewers* under *Settings → Environments → production* if prd
promotions should need a second person to approve.

## Using the tags

Point each stage at its tag, e.g. in Helm:

```yaml
image:
  tag: dev-latest   # int-latest / prd-latest on the other stages
```

Because the tags move, the pull policy must be `Always` (the Helm chart's default
for `image.pullPolicy`) and the deployment has to be restarted to pick up a new image. A running browser (e.g. a wall
display) keeps the old frontend until it is reloaded.

## Who can deploy

Anyone who can push tags to the repository can trigger a dev or int build. Restrict
`dev-latest` / `int-latest` with a tag ruleset (*Settings → Rules*) if needed. The
prd promotion can be restricted with the `production` environment above.
