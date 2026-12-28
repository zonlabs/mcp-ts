---
title: "Community MCP Servers"
sidebarTitle: "Community Servers"
description: "Directory of third-party remote MCP servers that work with mcp-ts."
icon: "globe"
---

A community-maintained directory of third-party MCP servers compatible with `@mcp-ts/client`.

<Note>
These servers are operated independently by third parties and are not maintained or endorsed by `mcp-ts`. Review each provider's terms, authentication requirements, and data handling before connecting.
</Note>

## Quick Example (Exa)

Connect any remote MCP server using `client.mcpServers.create`:

```typescript
await client.mcpServers.create({
  userId,
  name: 'Exa',
  url: 'https://mcp.exa.ai/mcp',
  description: 'Web search and research MCP server',
  auth: { type: 'none' }, // or { type: 'bearer', token: process.env.EXA_API_KEY } or { type: 'oauth', config: { clientMetadataUrl: 'https://your-app.com/oauth/client-metadata.json' } }
});
```

## Submitting a Server

To add a third-party MCP server, open a PR that adds **one `<Accordion>` entry** under **Directory** below:

- **One entry only** — do not add dedicated guide pages under `docs/examples/` or presets in `examples/next`.
- **Plain links only** — no tracking, referral, or affiliate query parameters (e.g. `?ref=...`, `?utm_...`).
- **Accurate auth & pricing** — state clearly whether the server requires an API key, OAuth, or paid credits.
- **Safety notes** — call out side effects, credit spend, or data sharing clearly.
- **Verified by a human** — confirm the endpoint works against MCP Streamable HTTP (or SSE) before opening the PR.

<Accordion title="Copy-paste entry template">
```mdx
<Accordion title="Server Name — Short tagline">
  - **Description:** Short summary of what the server does.
  - **Endpoint:** `https://example.com/mcp`
  - **Transport:** Streamable HTTP
  - **Auth:** None / Bearer API key / OAuth (CIMD or DCR)
  - **Access & Pricing:** Free / Paid credits / Read-only public tier
  - **Key Tools:** `tool_a`, `tool_b`, `tool_c`
  - **Docs:** [Provider Docs](https://example.com/docs)
  - **Notes (optional):** Only include when applicable (safety, data handling, credit spend, rate limits).
</Accordion>
```
</Accordion>

## Directory

<AccordionGroup>
  <Accordion title="Floo — Build & run production web apps">
    - **Description:** Build and run production web apps with hosting, Postgres, auth, scheduled jobs, and storage.
    - **Endpoint:** `https://api.getfloo.com/mcp`
    - **Transport:** Streamable HTTP
    - **Auth:** Bearer API key (`FLOO_KEY`)
    - **Access & Pricing:** Account / API key required
    - **Key Tools (40):** `list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `list_deploys`, `get_logs`, `set_env_var`
    - **Docs:** [Floo MCP Docs](https://getfloo.com/docs/guides/mcp)
  </Accordion>

  <Accordion title="Health Vietnam — Medical guides & clinical calculators">
    - **Endpoint:** `https://healthvietnam.com/mcp`
    - **Transport:** Streamable HTTP
    - **Auth:** None (public, zero-auth)
    - **Access & Pricing:** Free, read-only
    - **Key Tools (12):** `calculate_health_metric`, `recommend_clinical_tools`, `get_clinical_methodology`, `get_health_quiz_methodology`, `search_medical_hubs`, `get_medical_knowledge_graph`
    - **Docs:** [Health Vietnam](https://healthvietnam.com/ai-agent) · [GitHub](https://github.com/healthvietnam/healthvietnam.com)
    - **Notes:** Informational clinical references only — not for diagnosis or treatment. Never send PHI or PII.
  </Accordion>

  <Accordion title="Magic Hour — Create & edit video, images, and audio">
    - **Endpoint:** `https://mcp.magichour.ai/?profile=core`
    - **Transport:** Streamable HTTP
    - **Auth:** Bearer API key (`MAGIC_HOUR_API_KEY`)
    - **Access & Pricing:** Paid credits from the account behind the API key
    - **Capabilities:** Text to video, image to video, face swap, lip sync, video translation, image generation/editing, voice generation
    - **Docs:** [Magic Hour MCP](https://magichour.ai/mcp) · [API Keys](https://magichour.ai/developer?tab=api-keys)
    - **Notes:** Generations spend account credits. Prompts and supplied files are sent to Magic Hour.
  </Accordion>

  <Accordion title="MartLLM — Make pictures, videos, music and speech">
    - **Description:** Make pictures, videos, music and speech, and run text models, from one API key. Look up each model's price and options, and price a request before it runs.
    - **Endpoint:** `https://api.martllm.com/mcp`
    - **Transport:** Streamable HTTP
    - **Auth:** OAuth (DCR) or Bearer API key
    - **Access & Pricing:** Paid credits (prepaid balance). The read-only `https://api.martllm.com/mcp/public` endpoint needs no auth and serves `list_models`, `get_model` and `quote` for free.
    - **Key Tools:** `list_models`, `get_model`, `quote`, `generate_image`, `edit_image`, `start_video`, `wait_job`, `make_speech`, `start_music`, `balance`
    - **Docs:** [MartLLM MCP Docs](https://martllm.com/docs/mcp) · [API Keys](https://martllm.com/dashboard/keys)
    - **Notes:** Tools that make something spend the prepaid balance behind the key or sign-in. Prompts and supplied files are sent to MartLLM and the model provider that serves the request.
  </Accordion>

  <Accordion title="Grades.com — Review management for businesses">
    - **Description:** Read and search a business's reviews from every connected review site and location, draft replies, send review requests and see what AI assistants say about the business. Works for one business, multi-location brands and agencies.
    - **Endpoint:** `https://mcp.grades.com/mcp`
    - **Transport:** Streamable HTTP
    - **Auth:** OAuth 2.1 (DCR with PKCE) or Bearer API key
    - **Access & Pricing:** Paid plans (Starter $29 per location a month, Pro $149 and Premium $399 a month), 14-day free trial. A Grades.com account is required.
    - **Key Tools:** `company_list`, `review_list`, `review_search`, `review_stats`, `draft_reply`, `reply_review`, `review_request_send`
    - **Docs:** [Grades.com Reviews MCP](https://www.grades.com/developers/mcp) · [Connection guide](https://github.com/smart-sites/grades-reviews-mcp) · [API Keys](https://my.grades.com/connect)
    - **Notes:** Tools that post a reply, send a review request (an email or text to a real customer) or file a report return a preview first and act only after the user confirms. Review text and customer contact details are processed by Grades.com.
  </Accordion>
</AccordionGroup>
