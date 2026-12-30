# req2ado: instructions for Copilot

## Moving CI/CD from GitHub Actions to Azure Pipelines

The YAML files below are drafts translated from `.github/workflows/`. None has run on a TFS server. Where a draft and a workflow disagree, the workflow is what ran until now.

- The latest work is on `security/token-identity`. Merge it into `main` in TFS before building anything.

| GitHub workflow | Azure pipeline |
|---|---|
| `ci.yml` | `azure-pipelines/ci.yml` |
| `release.yml` | `azure-pipelines/release.yml` |
| `postgres-init-release.yml`, `valkey-init-release.yml` | `azure-pipelines/initializers-release.yml` |

`azure-pipelines/release.sh` reuses `.github/scripts/bump-version.sh`, so keep that script. Set `ADO_ALLOWED_ORG_URLS` and the shared service key in the deployment before upgrading.

Do it in this order, and ask before each pipeline or policy change:

1. Read the existing production pipelines and templates. Reuse their agent pool, JFrog service connection and templates.
2. Check what the agents have (engine, Node, registry access). Fill the placeholders in the `vars.yml` file, in TFS only.
3. Point base images, npm and other package downloads at JFrog. The Dockerfiles use public names.
4. Create the CI pipeline, run it on a branch, then add it as a required Build Validation policy on `main`.
5. Run the release pipeline with `dryRun` on. Check the version it chose and the image names.
6. Give the build service Contribute and Create tag, and permission to push the `[skip ci]` version commit past the branch policy.
7. Release for real once, and check the tag, the version commit and the image in JFrog. Only then add an automatic trigger.

Rules: Helm uses exact version tags, never `latest`; never push over an existing tag; build `linux/amd64` only; keep the image paths `elisradevops/<name>`. Keep the GitHub workflow files until the owner says to delete them.
