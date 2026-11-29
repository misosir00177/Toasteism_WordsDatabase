# Toast(e)ism REST API (v0.1 development)
 
Cloudflare Workers serves a read-only HTTPS JSON API for TouchDesigner. Firebase Hosting, Firebase Auth, Firestore and the existing React app remain unchanged. No D1 or KV. The Worker is **not yet deployed**. This branch must not be merged or released before live integration review.

## Contract
| Method | Path | Authentication | Response |
| --- | --- | --- | --- |
| GET | /api/v1/health | none | status, schemaVersion; worker liveness only |
| GET | /api/v1/topics | Bearer token | schemaVersion, topics [{topicId,name}] |
| GET | /api/v1/topics/:id | Bearer token | existing single-topic export format |
| GET | /api/v1/snapshot | Bearer token | schemaVersion, generatedAt, topics [{topicId,name,items}] |

Single-topic format matches examples/td-export-example.json. Items contain only id, text, sizeLevel, baseWeight; disabled items omitted, sorted by ID. Empty topics are valid. Missing topic is 404. Invalid/oversized upstream data fails rather than returning a truncated snapshot. 5000 documents per query is an initial safety ceiling, not a Firestore limit. Snapshot uses two queries and is not a transactional point-in-time view. No writes, no arbitrary collection selector. Responses are no-store. 401 unauthorized; 405 non-GET; 502 upstream failure; 503 misconfiguration/limit. No CORS needed for TD's Python client.

## Development (no credentials needed)
Node 22+; from repository root:
```sh
cd api
npm test
```
No runtime npm dependencies. Wrangler 4 is fetched on demand for dev/deploy; pin an exact reviewed release before production. Tests use synthetic data and a temporary RSA key. They do not verify real cloud connectivity.

## Cloud setup (manual, not performed)
1. In Google Cloud project toasteismwordsdatabase, create a **dedicated** read-only service account (Cloud Datastore Viewer / roles/datastore.viewer; scope to the relevant database if supported). Do not reuse the Firebase Hosting deploy account. Service account OAuth requests are authorized by IAM, not Firestore Security Rules; viewer permissions may cover other collections in the database, so protect the key and review IAM. Worker only accesses topics/contentItems. Consider a keyless identity design for longer-term production.
2. If service account key creation is permitted, download JSON securely and put it in Worker secret GOOGLE_SERVICE_ACCOUNT_JSON, not in Git. Set a different random 32+ character TD_API_TOKEN (recommend 32 random bytes encoded as hex). Rotate/revoke when needed. Never share the Google key with TD.
3. Install/authenticate Wrangler, copy .dev.vars.example to .dev.vars for private local testing. Replace placeholders; use the full JSON as a single quoted value. Use a separate dev project or test data as appropriate. Keep .dev.vars ignored.
4. From api/, run npm run dev. Check /api/v1/health, then authenticated endpoints. Configure the Worker and secrets in Cloudflare before public release. For manual deployment, use Wrangler secrets (wrangler secret put NAME), or create the worker in the dashboard first; run npm run deploy only with approval. Health only verifies execution, not credentials or Firestore.
5. TD uses its own bearer token and HTTPS URL, kept in local environment variables. Never commit them or place them in shared .toe files. Check wrong token, disabled items, nonexistent topic, offline and stale-cache handling before release.

## TD startup + event + offline
See ../examples/td_api_client.py for a Python standard-library reference client. It uses a worker thread for network operations; TD should poll the Future from its main thread and apply valid data only at the next safe interaction boundary. A good full snapshot is saved atomically and a failed fetch cannot replace it. Ship an independently validated default snapshot with the exhibition; if no network/cache/default data is available, expose a recoverable unavailable state instead of inventing content. No actual .toe project is modified.

## References
- https://firebase.google.com/docs/firestore/use-rest-api
- https://firebase.google.com/docs/firestore/security/iam
- https://developers.google.com/identity/protocols/oauth2/service-account
- https://developers.cloudflare.com/workers/configuration/secrets/
