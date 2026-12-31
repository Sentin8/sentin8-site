# Sentin8:Site - sentin8.dev
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](../LICENSE)
[![Built with TypeScript](https://img.shields.io/badge/Built%20with-TypeScript-blue.svg)](https://www.typescriptlang.org/)
[![Docs](https://img.shields.io/badge/docs/read-3aa757.svg)](https://sentin8.dev/docs/services/site)
[![Website](https://img.shields.io/badge/website-sentin8.dev-1a73e8.svg)](https://sentin8.dev)

> The public platform website at [sentin8.dev](https://sentin8.dev):
> every platform service, app, and SDK explained for developers and
> users, with the security model front and center. Built on
> `@sentin8/site-engine` (Docusaurus v3). Design of record:
> `design/sentin8-websites-design.md` (WEB).

## 1. Summary

sentin8.dev is the platform's product + developer website: a landing
page detailing every service, starter, app, and SDK as card
grids; per-service pages with use cases and API surface tables; the
five security pillars; developer quickstarts; sample code; Server-Driven UI
(SDUI) explained; and a **Reference** section harvested at build time
from every unit repo's own `README.md`/`DESIGN.md`/`BUSINESS.md`/
`SECURITY.md` - the repositories stay the source of truth.

## 2. Motivation

The tree's ~98 public repos carry maintainer-grade docs (366 files, 334
Mermaid diagrams) with no curated public surface. Developers evaluating
the platform need the "what is this and how do I build on it" layer:
product overviews, use cases, API surfaces, security guarantees - and
they need it to never drift from the code, which the build-time
harvester guarantees by construction.

## 3. Architecture

```mermaid
graph TD
    SJ["site.json<br/>(every service + starter + app + SDK + showcase)"]
    ENGINE["@sentin8/site-engine<br/>(pinned: git tag or local path)"]
    DOCS["docs/<br/>(hand-authored pages)"]
    REF["docs/reference/<br/>(harvested, gitignored)"]
    BUILD["docusaurus build"]
    PAGES["GitHub Pages<br/>(sentin8.dev)"]

    SJ --> BUILD
    ENGINE --> BUILD
    DOCS --> BUILD
    REPOS["unit repos<br/>(Sentin8 org, public)"] -- "harvest.mjs" --> REF
    REF --> BUILD
    BUILD --> PAGES
```

## 4. Content map

| Route | Content |
|---|---|
| `/` | Hero · service cards (one per `site.units` entry) · apps · SDKs · starters · security pillars · vertical showcase (8 cards → `{vertical}.dev`) |
| `/privacy` · `/terms` | Platform legal pages: Privacy Policy and Terms of Service (also the hosted-UI footer defaults) |
| `/docs/` | Platform overview |
| `/docs/security/` | The five pillars, fail-closed discipline, 8-step pipeline |
| `/docs/services/{svc}` | Per service: use cases · API surface table · events |
| `/docs/apps/{app}` · `/docs/sdk/{rust,flutter}` | Apps and SDKs |
| `/docs/developers/` · `sdui/` | Dev story · SDUI contract |
| `/docs/samples/` | cURL / Dart first calls |
| `/docs/reference/{unit}/` | Harvested README/DESIGN/BUSINESS/SECURITY per unit |

## 5. Development

```bash
npm install     # installs @sentin8/site-engine (pinned)
npm run harvest # renders docs/reference/ from the sibling repos (offline)
npm start       # dev server
npm run build   # production build (fails on broken links)
```

Adding a unit: add its entry to `site.json` (`units`, `apps`, or `sdks`) →
the harvester pulls the repo's `PRODUCT.md`/`README.md`/`DESIGN.md`/
`BUSINESS.md`/`SECURITY.md` and, when the repo carries `docs/openapi.json`,
generates its interactive API reference. Nothing else is hand-written.

The hero system map is `site.json`'s `map.planes` - each plane lists unit
**slugs**, and the page resolves display names from the inventory. Every unit
must be placed there: the landing page throws at build time listing any unit
the map omits, so a new service cannot go missing from the first thing a
visitor sees.

## 6. Deployment

Push to `main` -> `ci.yml` calls `Sentin8/sentin8-ci site.yml@ci-v3` ->
harvest -> build -> deploy to GitHub Pages. A pull request builds without
deploying; a weekly schedule re-harvests so sibling-repo doc edits land
without a site commit; `workflow_dispatch` rebuilds on demand. The site
carries no release lane - the push lane is the publish path. Custom
domain (`sentin8.dev`) via `static/CNAME` (operator DNS step:).

## 7. Unresolved questions

See the design doc's open questions (): analytics, live
playgrounds, i18n, OpenAPI pages.

---

**Architecture & Design:** Sentin8:Site and its underlying concepts were designed by [Hamid Jahanzad](https://www.linkedin.com/in/hamidjahanzad/).