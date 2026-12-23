{{/* Snapshot of https://models.dev/api.json, keyed by exact proxy ID.
     Only project modalities supported by Pi. Costs are API estimates in USD per million tokens, not subscription charges. */}}
{{- define "manolo.modelCatalog" -}}
# opencode-go
opencode-go/deepseek-v4.1-flash:
  name: DeepSeek V4.1 Flash 1214
  cost: {input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0}
  contextWindow: 1000000
  maxTokens: 384000
  reasoning: true
  input: [text, image]
  thinkingLevelMap: &limited {"off": null, minimal: null, medium: null, max: max}
# openai: use the standard-price threshold as the effective context window.
gpt-6.3-astra: &gpt
  name: GPT-6.3 Astra
  cost:
    input: 8
    output: 40
    cacheRead: 0.4
    cacheWrite: 10
    tiers:
      - {inputTokensAbove: 272000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20}
  contextWindow: 272000
  maxTokens: 128000
  reasoning: true
  input: [text, image]
  thinkingLevelMap: {"off": null, minimal: null, xhigh: xhigh, max: max}
gpt-6.2-sol:
  <<: *gpt
  name: GPT-6.2 Sol
  cost:
    input: 2
    output: 10
    cacheRead: 0.1
    cacheWrite: 2.5
    tiers:
      - {inputTokensAbove: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5}
gpt-6-luna:
  <<: *gpt
  name: GPT-6 Luna
  cost:
    input: 0.1
    output: 0.5
    cacheRead: 0.01
    cacheWrite: 0.125
    tiers:
      - {inputTokensAbove: 272000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25}
  thinkingLevelMap: {"off": none, minimal: null, xhigh: xhigh, max: max}
# zai
glm-5.4:
  name: GLM-5.4
  cost: {input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0}
  contextWindow: 1000000
  maxTokens: 131072
  reasoning: true
  input: [text, image]
  thinkingLevelMap: *limited
{{- end -}}
