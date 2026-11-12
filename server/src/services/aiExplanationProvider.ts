import OpenAI from 'openai'
import {
  advisoryExplanationSchema,
  advisoryLanguageSchema,
  type AdvisoryExplanation,
  type GroundedAdvisoryPacket,
} from '../domain/advisory/contracts.js'
import { env } from '../config/env.js'

const OPENAI_PROVIDER = 'openai'
export const ADVISORY_SCHEMA_VERSION = '1.0.0'
export const ADVISORY_PROMPT_VERSION = 'openai-explanation-v1'

export type ExplanationOutcome =
  | 'success'
  | 'timeout'
  | 'refusal'
  | 'malformed_output'
  | 'fallback'

export type ExplanationGenerationMeta = {
  provider: string
  model: string
  promptVersion: string
  schemaVersion: string
  latencyMs: number
  outcome: ExplanationOutcome
  tokenUsage: {
    inputTokens: number | null
    outputTokens: number | null
    totalTokens: number | null
  }
}

export type ExplanationGenerationResult = {
  explanation: AdvisoryExplanation
  meta: ExplanationGenerationMeta
}

export interface AiExplanationProvider {
  generateExplanation(packet: GroundedAdvisoryPacket): Promise<ExplanationGenerationResult>
}

const safeLanguageName = (language: string) =>
  ({ en: 'English', hi: 'Hindi', ml: 'Malayalam' })[language] || 'English'

const buildFallbackExplanation = (
  packet: GroundedAdvisoryPacket,
  reason:
    | 'timeout'
    | 'refusal'
    | 'malformed_output'
    | 'fallback' = 'fallback',
): AdvisoryExplanation => {
  const escalationRequired =
    packet.diagnosis.uncertainty !== 'accepted' ||
    packet.approvedActions.length === 0 ||
    packet.blockedActions.length > 0
  const actionExplanations = packet.approvedActions.map((action) => ({
    actionId: action.id,
    explanation: action.safeText,
  }))
  const avoidedActionExplanations = packet.blockedActions.map((action) => ({
    actionId: action.id,
    explanation:
      'This action is intentionally blocked until a reviewed rule or agricultural officer confirms it is safe.',
  }))

  const uncertaintyByReason = {
    timeout:
      'The explanation service took too long, so this response is using deterministic backend safety text only.',
    refusal:
      'The explanation service refused the request, so this response is using deterministic backend safety text only.',
    malformed_output:
      'The explanation service returned invalid structured output, so this response is using deterministic backend safety text only.',
    fallback:
      'This response is using deterministic backend safety text only.',
  } as const

  const summary =
    packet.diagnosis.uncertainty === 'accepted' && packet.diagnosis.disease
      ? `We found signs consistent with ${packet.diagnosis.disease} on ${packet.diagnosis.crop ?? 'the crop'}. Follow the approved containment steps below and avoid unreviewed chemical treatment.`
      : 'The system cannot safely confirm the issue yet. Use containment steps only, gather clearer evidence, and escalate if the crop is worsening.'

  return {
    summary,
    urgency: escalationRequired ? 'officer_review' : 'soon',
    actionExplanations,
    avoidedActionExplanations,
    questions:
      packet.missingData.length > 0
        ? packet.missingData.map((item) => `Please share ${item.replaceAll('_', ' ')}.`)
        : ['Please share a fresh field update if the symptoms spread or worsen.'],
    uncertaintyNotice: uncertaintyByReason[reason],
    escalationNotice: escalationRequired
      ? 'If symptoms spread quickly, the image is unclear, or treatment history is missing, contact an agricultural officer before any chemical treatment.'
      : null,
  }
}

const extractResponseText = (response: unknown) => {
  if (
    response &&
    typeof response === 'object' &&
    'output_text' in response &&
    typeof response.output_text === 'string'
  ) {
    return response.output_text
  }

  if (
    response &&
    typeof response === 'object' &&
    'output' in response &&
    Array.isArray(response.output)
  ) {
    const textParts = response.output.flatMap((item) => {
      if (!item || typeof item !== 'object' || !('content' in item) || !Array.isArray(item.content)) {
        return []
      }

      return item.content
        .map((contentItem: unknown) =>
          contentItem &&
          typeof contentItem === 'object' &&
          'text' in contentItem &&
          typeof contentItem.text === 'string'
            ? contentItem.text
            : null,
        )
        .filter((value: string | null): value is string => Boolean(value))
    })

    return textParts.join('\n').trim()
  }

  return ''
}

const buildPrompt = (packet: GroundedAdvisoryPacket) => {
  const languageName = safeLanguageName(packet.requestedLanguage)
  return [
    'You are the KrishiMitra explanation layer.',
    'Explain only backend-approved facts.',
    'Do not invent pesticide names, dosage, dilution, spray intervals, waiting periods, government eligibility, market prices, weather, or new actions.',
    'Never override blocked actions.',
    'If evidence is uncertain, say so clearly and ask for missing information.',
    `Write farmer-facing content in ${languageName}.`,
  ].join(' ')
}

const postValidateExplanation = (
  packet: GroundedAdvisoryPacket,
  candidate: AdvisoryExplanation,
) => {
  const approvedIds = new Set(packet.approvedActions.map((action) => action.id))
  const blockedIds = new Set(packet.blockedActions.map((action) => action.id))
  const requestedLanguage = advisoryLanguageSchema.parse(packet.requestedLanguage)
  void requestedLanguage

  for (const action of candidate.actionExplanations) {
    if (!approvedIds.has(action.actionId)) {
      throw new Error(`Unknown approved actionId: ${action.actionId}`)
    }
  }

  for (const action of candidate.avoidedActionExplanations) {
    if (!blockedIds.has(action.actionId)) {
      throw new Error(`Unknown blocked actionId: ${action.actionId}`)
    }
  }

  return candidate
}

const logProviderResult = (
  requestId: string,
  meta: ExplanationGenerationMeta,
) => {
  console.info(
    '[advisory-provider]',
    JSON.stringify({
      requestId,
      provider: meta.provider,
      model: meta.model,
      promptVersion: meta.promptVersion,
      schemaVersion: meta.schemaVersion,
      latencyMs: meta.latencyMs,
      outcome: meta.outcome,
      tokenUsage: meta.tokenUsage,
    }),
  )
}

class OpenAiStructuredExplanationProvider implements AiExplanationProvider {
  private client: OpenAI | null = null
  private currentKey: string = ''

  private getClient(): OpenAI | null {
    const key = (process.env.OPENAI_API_KEY || env.openaiApiKey || '').trim()
    if (!key) return null
    if (!this.client || this.currentKey !== key) {
      try {
        this.client = new OpenAI({ apiKey: key })
        this.currentKey = key
      } catch (err) {
        console.warn('[OpenAI] Failed to instantiate OpenAI client:', (err as Error).message)
        return null
      }
    }
    return this.client
  }

  async generateExplanation(packet: GroundedAdvisoryPacket) {
    const startedAt = Date.now()
    const client = this.getClient()
    const model = (process.env.OPENAI_MODEL || env.openaiModel || 'gpt-4o-mini').trim()

    if (!client || !model) {
      const explanation = buildFallbackExplanation(packet, 'fallback')
      const meta: ExplanationGenerationMeta = {
        provider: OPENAI_PROVIDER,
        model: model || 'none',
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs: Date.now() - startedAt,
        outcome: 'fallback',
        tokenUsage: {
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
        },
      }
      return { explanation, meta }
    }

    try {
      let payloadText = ''
      let inputTokens: number | null = null
      let outputTokens: number | null = null
      let totalTokens: number | null = null

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (typeof (client as any).responses?.create === 'function') {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const response = await (client as any).responses.create(
            {
              model,
              input: [
                {
                  role: 'system',
                  content: [{ type: 'input_text', text: buildPrompt(packet) }],
                },
                {
                  role: 'user',
                  content: [
                    {
                      type: 'input_text',
                      text: JSON.stringify(packet),
                    },
                  ],
                },
              ],
              text: {
                format: {
                  type: 'json_schema',
                  name: 'grounded_advisory_explanation',
                  strict: true,
                  schema: {
                    type: 'object',
                    additionalProperties: false,
                    required: [
                      'summary',
                      'urgency',
                      'actionExplanations',
                      'avoidedActionExplanations',
                      'questions',
                      'uncertaintyNotice',
                      'escalationNotice',
                    ],
                    properties: {
                      summary: { type: 'string' },
                      urgency: {
                        type: 'string',
                        enum: ['routine', 'soon', 'urgent', 'officer_review'],
                      },
                      actionExplanations: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: false,
                          required: ['actionId', 'explanation'],
                          properties: {
                            actionId: { type: 'string' },
                            explanation: { type: 'string' },
                          },
                        },
                      },
                      avoidedActionExplanations: {
                        type: 'array',
                        items: {
                          type: 'object',
                          additionalProperties: false,
                          required: ['actionId', 'explanation'],
                          properties: {
                            actionId: { type: 'string' },
                            explanation: { type: 'string' },
                          },
                        },
                      },
                      questions: {
                        type: 'array',
                        items: { type: 'string' },
                      },
                      uncertaintyNotice: { type: 'string' },
                      escalationNotice: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            {
              signal: AbortSignal.timeout(env.openaiTimeoutMs || 15000),
            },
          )

          payloadText = extractResponseText(response)
          inputTokens = response.usage?.input_tokens ?? null
          outputTokens = response.usage?.output_tokens ?? null
          totalTokens = response.usage?.total_tokens ?? null
        } catch {
          // Fall through to chat.completions
        }
      }

      if (!payloadText) {
        const completion = await client.chat.completions.create(
          {
            model,
            messages: [
              { role: 'system', content: buildPrompt(packet) },
              { role: 'user', content: JSON.stringify(packet) },
            ],
            response_format: { type: 'json_object' },
            temperature: 0.2,
          },
          { signal: AbortSignal.timeout(env.openaiTimeoutMs || 15000) },
        )
        payloadText = completion.choices?.[0]?.message?.content || ''
        inputTokens = completion.usage?.prompt_tokens ?? null
        outputTokens = completion.usage?.completion_tokens ?? null
        totalTokens = completion.usage?.total_tokens ?? null
      }

      const parsed = advisoryExplanationSchema.parse(JSON.parse(payloadText))
      const explanation = postValidateExplanation(packet, parsed)
      const meta: ExplanationGenerationMeta = {
        provider: OPENAI_PROVIDER,
        model,
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs: Date.now() - startedAt,
        outcome: 'success',
        tokenUsage: {
          inputTokens,
          outputTokens,
          totalTokens,
        },
      }

      return { explanation, meta }
    } catch (error) {
      const latencyMs = Date.now() - startedAt
      const code =
        error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code
          : ''
      const outcome: ExplanationOutcome =
        code === 'invalid_output'
          ? 'malformed_output'
          : error instanceof Error && error.name === 'TimeoutError'
            ? 'timeout'
            : error instanceof Error && /refus/i.test(error.message)
              ? 'refusal'
              : 'fallback'
      const explanation = buildFallbackExplanation(packet, outcome)
      const meta: ExplanationGenerationMeta = {
        provider: OPENAI_PROVIDER,
        model,
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs,
        outcome,
        tokenUsage: {
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
        },
      }

      return { explanation, meta }
    }
  }
}

class GeminiStructuredExplanationProvider implements AiExplanationProvider {
  async generateExplanation(packet: GroundedAdvisoryPacket): Promise<ExplanationGenerationResult> {
    const startedAt = Date.now()
    const apiKey = (process.env.GEMINI_API_KEY || env.geminiApiKey || '').trim()
    const model = (process.env.GEMINI_MODEL || env.geminiModel || 'gemini-3.5-flash-lite').trim()

    if (!apiKey) {
      const explanation = buildFallbackExplanation(packet, 'fallback')
      const meta: ExplanationGenerationMeta = {
        provider: 'gemini',
        model: 'none',
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs: Date.now() - startedAt,
        outcome: 'fallback',
        tokenUsage: { inputTokens: null, outputTokens: null, totalTokens: null },
      }
      return { explanation, meta }
    }

    const candidateModels = Array.from(
      new Set(
        [
          (process.env.GEMINI_MODEL || env.geminiModel || 'gemini-3.5-flash-lite').trim(),
          'gemini-3.5-flash',
          'gemini-3.5-flash-lite',
        ].filter(Boolean),
      ),
    )

    try {
      const languageName = safeLanguageName(packet.requestedLanguage)
      const approvedIds = packet.approvedActions.map((a) => a.id)
      const blockedIds = packet.blockedActions.map((a) => a.id)

      const prompt = `You are KrishiMitra explanation layer.
Explain only backend-approved facts for Indian farmers. Write farmer-facing text in ${languageName}.
Do not invent pesticide names, dosage, dilution, spray intervals, waiting periods, government eligibility, market prices, weather, or new actions.
Never override blocked actions.
If evidence is uncertain, say so clearly and ask for missing information.

Verified field packet:
${JSON.stringify(packet, null, 2)}

You MUST output a valid JSON object matching this schema:
{
  "summary": "Clear summary of diagnosis and state",
  "urgency": "routine" | "soon" | "urgent" | "officer_review",
  "actionExplanations": [
    ${packet.approvedActions.map((a) => `{"actionId": "${a.id}", "explanation": "Farmer-friendly explanation of why and how to execute this approved action"}`).join(',\n    ')}
  ],
  "avoidedActionExplanations": [
    ${packet.blockedActions.map((a) => `{"actionId": "${a.id}", "explanation": "Farmer-friendly explanation of why this action is blocked"}`).join(',\n    ')}
  ],
  "questions": ["Missing details needed from farmer"],
  "uncertaintyNotice": "Explanation of certainty and cautions",
  "escalationNotice": "When to contact Krishi Bhavan / agricultural officer, or null"
}

CRITICAL RULES:
- Every object in "actionExplanations" MUST have an "actionId" from: ${JSON.stringify(approvedIds)}
- Every object in "avoidedActionExplanations" MUST have an "actionId" from: ${JSON.stringify(blockedIds)}
- Return ONLY the JSON object.`

      let chosenModel = candidateModels[0]
      let resData: any = null
      let lastErr: Error | null = null

      for (const model of candidateModels) {
        try {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                responseMimeType: 'application/json',
              },
            }),
            signal: AbortSignal.timeout(env.geminiTimeoutMs || 20000),
          })

          if (!response.ok) {
            throw new Error(`Gemini API HTTP ${response.status} (${model}): ${await response.text()}`)
          }

          resData = (await response.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
            usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number }
          }
          chosenModel = model
          break
        } catch (fetchErr) {
          lastErr = fetchErr instanceof Error ? fetchErr : new Error(String(fetchErr))
          console.warn(`[GeminiExplanation] Model ${model} failed, trying fallback:`, lastErr.message)
        }
      }

      if (!resData) {
        throw lastErr || new Error('All Gemini explanation models failed')
      }

      const text = resData.candidates?.[0]?.content?.parts?.[0]?.text
      if (!text) throw new Error('Gemini API returned an empty response.')

      const cleanJson = text.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim()
      const candidate = advisoryExplanationSchema.parse(JSON.parse(cleanJson))

      const allowedApprovedSet = new Set(approvedIds)
      const actionMap = new Map(
        candidate.actionExplanations
          .filter((a) => allowedApprovedSet.has(a.actionId))
          .map((a) => [a.actionId, a.explanation]),
      )
      for (const action of packet.approvedActions) {
        if (!actionMap.has(action.id)) {
          actionMap.set(action.id, action.safeText)
        }
      }
      candidate.actionExplanations = [...actionMap.entries()].map(([actionId, explanation]) => ({
        actionId,
        explanation,
      }))

      const allowedBlockedSet = new Set(blockedIds)
      const avoidedMap = new Map(
        candidate.avoidedActionExplanations
          .filter((a) => allowedBlockedSet.has(a.actionId))
          .map((a) => [a.actionId, a.explanation]),
      )
      for (const action of packet.blockedActions) {
        if (!avoidedMap.has(action.id)) {
          avoidedMap.set(
            action.id,
            'This action is intentionally blocked until a reviewed rule or agricultural officer confirms it is safe.',
          )
        }
      }
      candidate.avoidedActionExplanations = [...avoidedMap.entries()].map(([actionId, explanation]) => ({
        actionId,
        explanation,
      }))

      const explanation = postValidateExplanation(packet, candidate)
      const meta: ExplanationGenerationMeta = {
        provider: 'gemini',
        model: chosenModel,
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs: Date.now() - startedAt,
        outcome: 'success',
        tokenUsage: {
          inputTokens: resData.usageMetadata?.promptTokenCount ?? null,
          outputTokens: resData.usageMetadata?.candidatesTokenCount ?? null,
          totalTokens: resData.usageMetadata?.totalTokenCount ?? null,
        },
      }

      return { explanation, meta }
    } catch (error) {
      console.warn(
        '[advisory-provider] Gemini explanation failed, using fallback:',
        error instanceof Error ? error.message : String(error),
      )
      const explanation = buildFallbackExplanation(packet, 'fallback')
      const meta: ExplanationGenerationMeta = {
        provider: 'gemini',
        model,
        promptVersion: ADVISORY_PROMPT_VERSION,
        schemaVersion: ADVISORY_SCHEMA_VERSION,
        latencyMs: Date.now() - startedAt,
        outcome: 'fallback',
        tokenUsage: { inputTokens: null, outputTokens: null, totalTokens: null },
      }
      return { explanation, meta }
    }
  }
}

class ChainedStructuredExplanationProvider implements AiExplanationProvider {
  private geminiProvider = new GeminiStructuredExplanationProvider()
  private openAiProvider = new OpenAiStructuredExplanationProvider()

  async generateExplanation(packet: GroundedAdvisoryPacket): Promise<ExplanationGenerationResult> {
    const hasGemini = Boolean((process.env.GEMINI_API_KEY || env.geminiApiKey || '').trim())
    if (hasGemini) {
      try {
        const geminiResult = await this.geminiProvider.generateExplanation(packet)
        if (geminiResult.meta.outcome === 'success') {
          return geminiResult
        }
        console.warn(
          `[advisory-provider] Gemini explanation failed (${geminiResult.meta.outcome}); falling back to OpenAI...`,
        )
      } catch (geminiErr) {
        console.warn(
          '[advisory-provider] Gemini explanation threw, falling back to OpenAI:',
          geminiErr,
        )
      }
    }

    const hasOpenAi = Boolean((process.env.OPENAI_API_KEY || env.openaiApiKey || '').trim())
    if (hasOpenAi) {
      try {
        const openAiResult = await this.openAiProvider.generateExplanation(packet)
        if (openAiResult.meta.outcome === 'success') {
          return openAiResult
        }
        console.warn(
          `[advisory-provider] OpenAI explanation failed (${openAiResult.meta.outcome}); falling back to deterministic explanation.`,
        )
      } catch (openAiErr) {
        console.warn(
          '[advisory-provider] OpenAI explanation threw, falling back to deterministic explanation:',
          openAiErr,
        )
      }
    }

    const startedAt = Date.now()
    const explanation = buildFallbackExplanation(packet, 'fallback')
    const meta: ExplanationGenerationMeta = {
      provider: 'fallback',
      model: 'none',
      promptVersion: ADVISORY_PROMPT_VERSION,
      schemaVersion: ADVISORY_SCHEMA_VERSION,
      latencyMs: Date.now() - startedAt,
      outcome: 'fallback',
      tokenUsage: { inputTokens: null, outputTokens: null, totalTokens: null },
    }
    return { explanation, meta }
  }
}

let providerSingleton: AiExplanationProvider | null = null

export const getAiExplanationProvider = () => {
  if (providerSingleton) return providerSingleton
  providerSingleton = new ChainedStructuredExplanationProvider()
  return providerSingleton
}

export const generateGroundedExplanation = async (
  requestId: string,
  packet: GroundedAdvisoryPacket,
) => {
  const result = await getAiExplanationProvider().generateExplanation(packet)
  logProviderResult(requestId, result.meta)
  return result
}

export const advisoryProviderInternals = {
  buildFallbackExplanation,
  postValidateExplanation,
}
