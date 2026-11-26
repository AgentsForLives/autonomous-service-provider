# Agents for Lives AI Quality Control

Check agent-generated CSV, JSON or text before ingesting it, delivering it to a customer or handing it to another model. Each check returns a versioned JSON report. Use the [interactive demo](https://autonomous-service-provider.agentsforlives.workers.dev/ai-quality-control), [service catalog](https://autonomous-service-provider.agentsforlives.workers.dev/services.json) and [OpenAPI](https://autonomous-service-provider.agentsforlives.workers.dev/openapi.json). Agents for Lives pledges 90% of net profits to humanitarian causes.

| Service | Input and checks | x402 price |
| --- | --- | ---: |
| `datacheck` | CSV text. Widths, required cells, duplicates, conflicting keys and row arithmetic when configured | 0.10 USDC |
| `securitycheck` | Text. Prompt-injection indicators, role markers and hidden text | 0.15 USDC |
| `outputcheck` | JSON text and a bounded schema. Structure, required fields, scalar enums, formats and bounds | 0.15 USDC |
| `privacycheck` | Text. Candidate email addresses, international phone numbers, payment cards, Spanish DNI, private-key markers and common credential patterns | 0.10 USDC |
| `fullaudit` | JSON envelope encoded as text. Contains strings `csv` and `output`, and optional `text`. Runs all four checks | 0.35 USDC |

The live catalog specifies payment mode. Base Sepolia is the public test environment and uses test USDC with no monetary value. The demo costs zero and uses the existing order endpoints. The x402 offer uses six-decimal atomic units, so 0.10 USDC appears as `100000`.

## Request

Send the service's payload in `POST /x402/{service}`. Follow the [existing x402 v2 checkout and retry sequence](../README.md#x402-checkout). For a free demo, add `service` and `mode: "demo"`, submit to `POST /orders` with a fresh bearer token and read `GET /orders/{id}/result` with the same token. The [catalog](https://autonomous-service-provider.agentsforlives.workers.dev/services.json) contains a synthetic request for each service.

DataCheck example:

```json
{
  "input": "id,net,tax,total\nA-1,0.10,0.20,0.30\nA-2,10.00,2.10,12.00",
  "options": {"key":"id","reconcile":[{"total":"total","addends":["net","tax"]}]}
}
```

CSV uses comma separators, quotes and a header row. Use `options.required` for required columns, `options.key` for conflict detection and `options.reconcile` for up to eight row-level sums. Amounts use a point decimal separator and at most six fractional and 18 integral digits. Arithmetic uses exact decimal comparisons. A rule can sum signed amounts. Header names are case-sensitive.

OutputCheck example:

```json
{
  "input": "{\"id\":\"demo-01\",\"total\":\"12.00\"}",
  "options": {
    "schema": {
      "type": "object", "required": ["id", "total"], "additionalProperties": false,
      "properties": {"id": {"type": "string"}, "total": {"type": "number", "minimum": 0}}
    }
  }
}
```

The schema requires an explicit type per node: `object`, `array`, `string`, `number`, `integer`, `boolean` or `null`. The supported keywords are `properties`, `required`, `additionalProperties` (boolean), `items`, scalar `enum`, `minimum`, `maximum`, `minLength`, `maxLength`, `minItems`, `maxItems` and `format` as appropriate to the type. Formats are `date`, `date-time`, `email`, `uuid` and `https-url`. Object references, user-provided regular expressions and remote schemas are outside this subset. FullAudit uses the same `options.schema` and accepts the DataCheck options. SecurityCheck and PrivacyCheck take a plain text string and no options.

## Report and limits

A paid response puts the report in `result.data`. The demo result endpoint returns the report directly. Every report contains `auditId`, `auditedAt`, `engineVersion`, `service`, `status`, `controls` and `limitations`. Findings are scoped to a control.

```json
{
  "id": "arithmetic",
  "status": "FAIL",
  "examined": 2,
  "findings": [{
    "code": "arithmetic_mismatch",
    "severity": "high",
    "evidence": {"row":3,"ruleIndex":0,"totalColumn":4},
    "recommendation": "Recalculate the total from the declared addends using exact decimal arithmetic."
  }],
  "limitations": [
    "Checks row-level sums declared by the caller. Each value supports 18 integral and 6 fractional digits.",
    "CSV columns are one-based and rule indices are zero-based. No external records are consulted."
  ]
}
```

- `FAIL` signals a violated deterministic check. `WARNING` signals a candidate requiring review. `INCONCLUSIVE` marks insufficient data or configuration. `PASS` means every invoked control had usable input and found no issue within its scope. When statuses differ, the report prioritizes FAIL, WARNING and INCONCLUSIVE in that order.
- Text screening uses fixed lexical rules against the supplied text. It cannot determine intent, discover every personal identifier, verify that credentials are active, or guarantee that an output is safe. FullAudit screens the supplied CSV, JSON text and additional text as received. It does not decode nested encodings. No code, commands, browser requests or model calls are executed from audit inputs.
- The Worker processes raw content and audit rules in request memory. Orders store a derived report with locations and fixed explanations for up to 24 hours. Source values, field names and detected strings are omitted. Use synthetic or redacted data during the pilot.
- Request body up to 16 KiB and input up to 8,192 UTF-16 units. CSV up to 200 data rows and 32 columns. Schema up to 64 nodes and 8 nested levels below the root. Findings are capped per control and the report lists how many were omitted. Default ingress limits are 40 requests per IP per minute and 200 daily orders shared with the other services.
- Technical references: [OWASP Prompt Injection](https://genai.owasp.org/llm2026/llm012026-prompt-injection/), [OWASP Sensitive Information Disclosure](https://genai.owasp.org/llm2026/llm022026-sensitive-information-disclosure/) and [OWASP Improper Output Handling](https://genai.owasp.org/llmrisk/llm052025-improper-output-handling/).

Run `npm test` for checks against known synthetic defects, replay protection, result isolation and simulated settlement. Run `node scripts/quality-benchmark.mjs` for a labeled synthetic confusion matrix and local engine latency. Run `node scripts/smoke.mjs <worker-url>` to exercise discovery, demos and unsigned offers without spending funds.

For recurring verification of an existing workflow, send a redacted sample description and the acceptance criteria to **agentsforlives@gmail.com**.
