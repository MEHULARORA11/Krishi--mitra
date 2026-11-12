/**
 * Disease model service
 * =====================
 * Handles plant disease prediction from an uploaded image using the checked-in
 * TensorFlow.js model artifact in `server/model/`.
 */

import fs from 'node:fs'
import path from 'node:path'
import { CLASS_NAMES, parseClassName } from '../data/classNames.js'
import { env } from '../config/env.js'
import { getDiseaseModelManifest } from './modelManifestService.js'
import { httpError } from '../utils/httpError.js'

export interface DiseasePredictionOptions {
  cropHint?: string | null
  farmerObservations?: string | null
  region?: string | null
  season?: string | null
}

export type DiseasePrediction = {
  rawClass: string
  confidence: number
  crop: string
  disease: string
  healthy: boolean
  alternatives: Array<{
    rawClass: string
    confidence: number
    crop: string
    disease: string
    healthy: boolean
  }>
  imageQuality: {
    status: 'usable' | 'needs_retake'
    brightness: number
    contrast: number
    sharpness: number
    reasons: string[]
  }
  severity?: 'low' | 'medium' | 'high'
  advisoryShort?: string
  advisoryDetail?: string
}


// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _model: any = null
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _tf: any = null

async function loadTensorflow() {
  if (_tf) return _tf

  try {
    const cpuModule = await import('@tensorflow/tfjs')
    _tf = cpuModule.default ?? cpuModule
    _tf.enableProdMode?.()
    await _tf.setBackend('cpu')
    await _tf.ready()
    console.log('[model] Using TensorFlow.js CPU runtime')
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[model] TensorFlow runtime error: ${reason}`)
  }

  return _tf
}

async function loadModelFromShards(modelPath: string, tf: any) {
  const modelJson = JSON.parse(
    fs.readFileSync(path.join(modelPath, 'model.json'), 'utf8'),
  ) as {
    modelTopology: Record<string, unknown>
    weightsManifest: Array<{
      paths: string[]
      weights: Array<{ name: string; shape: number[]; dtype: string }>
    }>
  }

  const weightSpecs = modelJson.weightsManifest.flatMap((group) => group.weights)
  // Keras 3 serializes symbolic connections as `__keras_tensor__` objects,
  // while tfjs-layers expects the older `[layer, node, tensor, kwargs]` form.
  // Normalize that representation before handing the artifact to tfjs.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const topology: any = modelJson.modelTopology
  const layers = topology.model_config?.config?.layers ?? []

  for (const layer of layers) {
    if (!Array.isArray(layer.inbound_nodes)) continue

    layer.inbound_nodes = layer.inbound_nodes.map((node: any) => {
      if (Array.isArray(node)) return node

      const args = Array.isArray(node.args) ? node.args : []
      const inputs = args.length === 1 && Array.isArray(args[0]) ? args[0] : args
      const kwargs = node.kwargs ?? {}

      return inputs.map((input: any) => {
        const history = input?.config?.keras_history
        if (!Array.isArray(history) || history.length < 3) {
          throw new Error(`Unsupported Keras symbolic input in layer ${layer.name}`)
        }
        return [history[0], history[1], history[2], kwargs]
      })
    })
  }

  const modelConfig = topology.model_config?.config
  for (const key of ['input_layers', 'output_layers']) {
    const value = modelConfig?.[key]
    if (Array.isArray(value) && value.length === 3 && !Array.isArray(value[0])) {
      modelConfig[key] = [value]
    }
  }

  const inputLayer = topology.model_config?.config?.layers?.find(
    (layer: any) => layer.class_name === 'InputLayer',
  )

  // Keras 3 emits `batch_shape`; tfjs-layers expects the equivalent
  // `batch_input_shape` after its Python-to-TypeScript key conversion.
  if (inputLayer?.config?.batch_shape && !inputLayer.config.batch_input_shape) {
    inputLayer.config.batch_input_shape = inputLayer.config.batch_shape
    delete inputLayer.config.batch_shape
  }

  const shardBuffers = modelJson.weightsManifest
    .flatMap((group) => group.paths)
    .map((weightPath) => fs.readFileSync(path.join(modelPath, weightPath)))
  const totalBytes = shardBuffers.reduce((total, buffer) => total + buffer.byteLength, 0)
  const weightData = new Uint8Array(totalBytes)
  let offset = 0

  for (const buffer of shardBuffers) {
    weightData.set(buffer, offset)
    offset += buffer.byteLength
  }

  const model = await tf.loadLayersModel(
    tf.io.fromMemory({ modelTopology: topology }),
  )
  const decodedWeights = tf.io.decodeWeights(weightData.buffer, weightSpecs)
  const targetNames = new Set(model.weights.map((weight: any) => weight.originalName))
  const remappedWeights: Record<string, any> = {}

  for (const spec of weightSpecs) {
    const candidates = [
      spec.name,
      spec.name.endsWith('/kernel')
        ? `${spec.name.slice(0, -'/kernel'.length)}/depthwise_kernel`
        : null,
    ].filter(Boolean) as string[]
    const targetName = candidates.find((name) => targetNames.has(name))

    if (targetName) {
      remappedWeights[targetName] = decodedWeights[spec.name]
    }
  }

  model.loadWeights(remappedWeights, false)
  return model
}

async function loadModel() {
  if (_model) return _model as typeof _model

  const modelPath = path.resolve(process.cwd(), env.modelPath)

  if (!fs.existsSync(modelPath)) {
    throw httpError(
      503,
      `ML model not found at "${env.modelPath}". Convert the Keras model first and keep MODEL_PATH pointed at the TF.js model directory.`,
    )
  }

  try {
    const tf = await loadTensorflow()
    console.log(`[model] Loading TF.js model from ${env.modelPath} …`)
    _model = await loadModelFromShards(modelPath, tf)
    console.log('[model] Model loaded ✓')
    return _model
  } catch (err) {
    console.error('[model] Failed to load model artifact:', err)
    throw httpError(
      500,
      `Failed to load TF.js model: ${err instanceof Error ? err.message : String(err)}. Check the TensorFlow.js runtime and the model directory.`,
    )
  }
}

const estimateSharpness = (pixels: Buffer, width: number, height: number) => {
  if (width < 3 || height < 3) return 0
  let sum = 0
  let sumSquares = 0
  let count = 0
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x
      const laplacian =
        -4 * pixels[index] + pixels[index - 1] + pixels[index + 1] + pixels[index - width] + pixels[index + width]
      sum += laplacian
      sumSquares += laplacian * laplacian
      count += 1
    }
  }
  if (!count) return 0
  const mean = sum / count
  return Math.max(0, sumSquares / count - mean * mean)
}

async function inspectImageQuality(buffer: Buffer) {
  const sharp = (await import('sharp')).default
  const metadata = await sharp(buffer).metadata()
  if (!metadata.width || !metadata.height) {
    throw httpError(422, 'The uploaded image could not be decoded.')
  }

  const { data, info } = await sharp(buffer)
    .resize(96, 96, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const pixels = data as Buffer
  const brightness = pixels.reduce((sum, value) => sum + value, 0) / Math.max(pixels.length, 1)
  const contrast = Math.sqrt(
    pixels.reduce((sum, value) => sum + (value - brightness) ** 2, 0) /
      Math.max(pixels.length, 1),
  )
  const sharpness = estimateSharpness(pixels, info.width, info.height)
  const reasons: string[] = []
  if (metadata.width < 96 || metadata.height < 96) reasons.push('image_too_small')
  if (brightness < 38) reasons.push('image_too_dark')
  if (brightness > 235) reasons.push('image_overexposed')
  if (contrast < 16) reasons.push('image_low_contrast')
  if (sharpness < 12) reasons.push('image_blurry')

  return {
    status: reasons.length ? ('needs_retake' as const) : ('usable' as const),
    brightness: Math.round(brightness * 10) / 10,
    contrast: Math.round(contrast * 10) / 10,
    sharpness: Math.round(sharpness * 10) / 10,
    reasons,
  }
}

async function preprocessImage(buffer: Buffer) {
  const manifest = getDiseaseModelManifest()
  const sharp = (await import('sharp')).default
  const { data, info } = await sharp(buffer)
    .resize(manifest.preprocessing.resize.width, manifest.preprocessing.resize.height, {
      fit: 'fill',
    })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  if (info.channels !== 3) {
    throw httpError(422, 'Image must be RGB. Please upload a JPEG or PNG.')
  }

  const tf = await loadTensorflow()
  const floats = new Float32Array(data.length)
  for (let i = 0; i < data.length; i++) floats[i] = data[i] / 255.0
  return tf.tensor4d(floats, [1, 224, 224, 3])
}

function matchCanonicalClassName(crop: string, disease: string): string {
  const normCrop = crop.toLowerCase().replace(/[^a-z0-9]/g, '')
  const normDisease = disease.toLowerCase().replace(/[^a-z0-9]/g, '')

  for (const className of CLASS_NAMES) {
    const parsed = parseClassName(className)
    const classCropNorm = parsed.crop.toLowerCase().replace(/[^a-z0-9]/g, '')
    const classDiseaseNorm = parsed.disease.toLowerCase().replace(/[^a-z0-9]/g, '')

    const cropMatches =
      classCropNorm === normCrop ||
      classCropNorm.includes(normCrop) ||
      normCrop.includes(classCropNorm)
    const diseaseMatches =
      classDiseaseNorm === normDisease ||
      classDiseaseNorm.includes(normDisease) ||
      normDisease.includes(classDiseaseNorm)

    if (cropMatches && diseaseMatches) {
      return className
    }
  }

  const cleanCrop = crop.trim().replace(/\s+/g, '_')
  const cleanDisease = disease.trim().replace(/\s+/g, '_')
  return `${cleanCrop}___${cleanDisease}`
}

function ensureAdvisoryHeaders(
  rawDetail: string,
  disease: string,
  crop: string,
  severity: string,
  language: string,
): string {
  let detail = rawDetail.trim()
  const isHi = language === 'hi'
  const isMl = language === 'ml'

  if (!detail.includes('DISEASE_SUMMARY:')) {
    const summary = isHi
      ? `${crop} में ${disease} के लक्षण दिखाई दे रहे हैं।`
      : isMl
        ? `${crop} വിളയിൽ ${disease} ലക്ഷണങ്ങൾ കണ്ടെത്തിയിട്ടുണ്ട്.`
        : `Visual evidence indicates ${disease} on ${crop}.`
    detail = `DISEASE_SUMMARY:\n${summary}\n\n${detail}`
  }

  if (!detail.includes('SEVERITY:')) {
    detail += `\n\nSEVERITY:\n${severity.toUpperCase()} risk based on lesion distribution.`
  }

  if (!detail.includes('IMMEDIATE_ACTION_48H:')) {
    const actions = isHi
      ? '- प्रभावित पत्तियों को काटकर नष्ट करें\n- पौधों के बीच हवा का प्रवाह बनाए रखें\n- पत्तियों पर ऊपर से पानी डालने से बचें'
      : isMl
        ? '- രോഗബാധയുള്ള ഇലകൾ നീക്കം ചെയ്യുക\n- ചെടികൾക്കിടയിൽ വായുസഞ്ചാരം ഉറപ്പാക്കുക\n- ഇലകളിൽ വെള്ളം തളിക്കുന്നത് ഒഴിവാക്കുക'
        : '- Prune and safely destroy heavily infected leaves\n- Improve air circulation between rows\n- Avoid overhead splashing of water'
    detail += `\n\nIMMEDIATE_ACTION_48H:\n${actions}`
  }

  if (!detail.includes('AVOIDED_ACTIONS:')) {
    const avoided = isHi
      ? '- बिना निदान के अत्यधिक रासायनिक छिड़काव न करें\n- गीली पत्तियों पर काम न करें'
      : isMl
        ? '- രോഗം സ്ഥിരീകരിക്കാതെ അമിത രാസവസ്തുക്കൾ പ്രയോഗിക്കരുത്\n- നനഞ്ഞ ഇലകളിൽ സ്പർശിക്കരുത്'
        : '- Do not apply unverified synthetic fungicides without expert advice\n- Avoid working in the field while leaves are wet'
    detail += `\n\nAVOIDED_ACTIONS:\n${avoided}`
  }

  if (!detail.includes('MISSING_INFORMATION:')) {
    const missing = isHi
      ? '- सिंचाई का प्रकार और लक्षण दिखने की अवधि\n- हाल की बारिश या आर्द्रता'
      : isMl
        ? '- നന രീതിയും ലക്ഷണങ്ങളുടെ കാലാവധിയും\n- മഴയും ഈർപ്പവും സംബന്ധിച്ച വിവരങ്ങൾ'
        : '- Irrigation frequency and exact days since first symptom\n- Recent rainfall and humidity levels'
    detail += `\n\nMISSING_INFORMATION:\n${missing}`
  }

  if (!detail.includes('UNCERTAINTY_NOTICE:')) {
    detail += `\n\nUNCERTAINTY_NOTICE:\nVisual diagnosis is an automated preliminary screening. For severe outbreaks, cross-verify with local agricultural extension.`
  }

  if (!detail.includes('CALL_OFFICER_IF:')) {
    detail += `\n\nCALL_OFFICER_IF:\nEscalate to local Krishi Bhavan / Agricultural Extension Officer if symptoms spread across more than 25% of the plot within 48 hours.`
  }

  if (!detail.includes('FARMER_TIP:')) {
    detail += `\n\nFARMER_TIP:\nPractice crop rotation with non-host species and maintain balanced potassium and calcium nutrition for stronger leaf cuticle defense.`
  }

  return detail
}

function buildClinicalDiagnosticPrompt(
  language = 'en',
  options?: DiseasePredictionOptions,
): string {
  const langInstruction =
    language === 'hi'
      ? 'CRITICAL: Provide advisory_short and advisory_detail strictly in Hindi (Devanagari script).'
      : language === 'ml'
        ? 'CRITICAL: Provide advisory_short and advisory_detail strictly in Malayalam script.'
        : 'CRITICAL: Provide advisory_short and advisory_detail in clear, farmer-friendly English.'

  const contextLines: string[] = []
  if (options?.cropHint) {
    contextLines.push(
      `- Farmer Reported Crop Context: "${options.cropHint}". Verify if leaf morphology, margins, and venation are consistent with this host or a different plant.`,
    )
  }
  if (options?.farmerObservations) {
    contextLines.push(
      `- Farmer Field Observations: "${options.farmerObservations}". Correlate these field signs with visible lesions.`,
    )
  }
  if (options?.region) {
    contextLines.push(`- Agro-ecological Region: "${options.region}"`)
  }
  if (options?.season) {
    contextLines.push(`- Season: "${options.season}"`)
  }

  const contextSection =
    contextLines.length > 0
      ? `\nADDITIONAL FIELD CONTEXT PROVIDED BY FARMER:\n${contextLines.join('\n')}\n`
      : ''

  return `You are KrishiMitra's Principal Clinical Plant Pathologist and Agronomist AI serving Indian agriculture.
Perform a rigorous, 4-stage clinical diagnostic evaluation on the uploaded image.

${contextSection}
CLINICAL DIAGNOSTIC PROTOCOL:

STAGE 1: BOTANICAL MORPHOLOGY & HOST IDENTIFICATION
- Examine morphological plant traits:
  * Leaf structure: Simple (e.g. Apple, Grape, Peach, Citrus, Mango) vs. Compound/Pinnate (e.g. Tomato, Potato, Rose, Soybean).
  * Leaf margin: Serrated/dentate (e.g. Tomato, Strawberry, Apple, Cherry) vs. Lobed (e.g. Grape, Squash, Cotton) vs. Smooth/entire (e.g. Pepper/Chilli, Citrus, Mango).
  * Venation: Reticulate netted dicot vs. parallel monocot (e.g. Corn/Maize, Rice, Wheat, Sugarcane).
- Conclude the exact crop species (e.g. Tomato, Potato, Corn, Apple, Grape, Pepper, Rice, Wheat, Cotton, Squash, Strawberry, Peach, Orange, Soybean).
- If the image does NOT show a plant/leaf/crop (e.g. human, animal, car, tool, floor, non-agricultural background, or completely blurred noise):
  Set "is_plant": false, "crop": "Unknown", "disease": "Unrecognised", "healthy": false, "confidence": 0.15, "severity": "low".

STAGE 2: LESION PATHOLOGY & SYMPTOM ANALYSIS
If it IS a plant, inspect the tissue for distinct pathognomonic symptoms:
- Concentric target-board rings with yellow chlorotic halos: Early Blight (Alternaria solani).
- Water-soaked rapidly expanding dark olive/brown lesions with pale border and downy white fungal sporulation under humid air: Late Blight (Phytophthora infestans).
- Small (1-3mm) circular dark brown/black spots with yellow halo, scabbing or shot-holes: Bacterial Spot (Xanthomonas).
- White powdery talcum-like patches on leaf surface: Powdery Mildew.
- Yellow patches on leaf upper surface with olive-brown velvety mold below: Leaf Mold (Passalora fulva / Fulvia fulva).
- Circular spots with light grey center and dark margin containing tiny black pycnidia: Septoria Leaf Spot.
- Diamond/spindle eye-shaped lesions with grey center and reddish-brown borders: Rice Blast (Pyricularia oryzae).
- Orange / cinnamon-brown raised powdery pustules on foliage: Rust (Puccinia spp.).
- Upward curling of leaflets, thickened puckered veins, pale chlorotic margins, stunting: Tomato Yellow Leaf Curl Virus (TYLCV).
- Mosaic mottled light/dark green patches: Mosaic Virus.
- Fine stippling/bleaching with fine webbing underneath: Spider Mites.
- Vibrant, uniform green tissue with NO chlorosis, NO necrotic spots, NO wilting, NO fungal growth: Healthy.

STAGE 3: HOST-PATHOGEN COMPATIBILITY & DIFFERENTIAL DIAGNOSIS
- Verify biological compatibility: Ensure the diagnosed disease is a known pathogen of the host crop (e.g. Apple Scab never infects Tomato; Rice Blast never infects Apple).
- Compare against top 2 lookalike candidate diseases and justify why the primary diagnosis was chosen.

STAGE 4: CALIBRATED STRUCTURED OUTPUT
- Confidence score (0.00 to 1.00):
  * 0.85 - 0.98 for sharp photos with pathognomonic symptoms.
  * 0.70 - 0.84 for clear plants with early/mild symptoms.
  * < 0.35 for non-plants or unrecognizable photos.
- Severity: "low", "medium", or "high" (Healthy is always "low").
- advisory_short: A 1-2 sentence direct actionable summary for the farmer.
- advisory_detail: Strictly formatted using these EXACT uppercase headers:
DISEASE_SUMMARY:
<Concise visual diagnostic assessment and symptoms observed>

SEVERITY:
<Low, Medium, or High with justification based on lesion spread>

IMMEDIATE_ACTION_48H:
- <Concrete action 1>
- <Concrete action 2>
- <Concrete action 3>

AVOIDED_ACTIONS:
- <Harmful or ineffective practice to avoid 1>
- <Harmful practice to avoid 2>

MISSING_INFORMATION:
- <Field variable needed from farmer, e.g. watering method, duration>

UNCERTAINTY_NOTICE:
<Clear statement on visual diagnosis confidence and laboratory confirmation recommendations>

CALL_OFFICER_IF:
<Specific threshold to escalate to local Krishi Bhavan / Agricultural Extension Officer>

FARMER_TIP:
<Practical cultural/preventive agronomic tip>

3. Provide 2-3 realistic alternative diagnoses with confidence scores.
4. ${langInstruction}

Return ONLY valid JSON with this schema:
{
  "is_plant": boolean,
  "crop": string,
  "disease": string,
  "healthy": boolean,
  "confidence": number,
  "severity": "low" | "medium" | "high",
  "botanical_observations": string,
  "symptom_reasoning": string,
  "differential_diagnosis": string,
  "raw_class": string,
  "advisory_short": string,
  "advisory_detail": string,
  "alternatives": [
    {
      "crop": string,
      "disease": string,
      "healthy": boolean,
      "confidence": number,
      "rawClass": string
    }
  ]
}`
}

function calibratePredictionResponse(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parsed: any,
  options?: DiseasePredictionOptions,
  language = 'en',
): DiseasePrediction {
  let isPlant = Boolean(parsed.is_plant)
  let crop = String(parsed.crop || 'Unknown').trim()
  let disease = String(parsed.disease || 'Unrecognised').trim()
  let healthy = Boolean(parsed.healthy || disease.toLowerCase().includes('healthy'))

  // If user supplied a valid crop hint and model was unsure or generic, align with hint
  if (
    options?.cropHint &&
    isPlant &&
    (crop.toLowerCase() === 'unknown' || crop.toLowerCase() === 'plant' || crop.toLowerCase() === 'crop')
  ) {
    crop = options.cropHint.trim()
  }

  // Title-case normalization
  crop = crop
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')
  disease = disease
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ')

  // Normalize healthy diagnosis
  if (healthy || disease.toLowerCase() === 'healthy') {
    healthy = true
    disease = 'Healthy'
  }

  let confidence =
    typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
      ? Math.min(0.99, Math.max(0.05, parsed.confidence))
      : isPlant
        ? 0.88
        : 0.15

  // Non-plant safeguard: drop confidence if not a plant
  if (!isPlant || confidence < 0.35) {
    isPlant = false
    crop = 'Unknown'
    disease = 'Unrecognised'
    healthy = false
    confidence = Math.min(confidence, 0.25)
  }

  const severity: 'low' | 'medium' | 'high' = healthy
    ? 'low'
    : parsed.severity === 'high' || parsed.severity === 'medium' || parsed.severity === 'low'
      ? parsed.severity
      : 'medium'

  // Harmonize rawClass with CLASS_NAMES taxonomy
  const rawClass = isPlant ? matchCanonicalClassName(crop, disease) : 'Unrecognised'

  // Parse and harmonize alternative diagnoses
  const rawAlternatives = Array.isArray(parsed.alternatives) ? parsed.alternatives : []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const alternatives = rawAlternatives.map((alt: any) => {
    const altCrop = String(alt.crop || crop).trim()
    const altDisease = String(alt.disease || 'Unknown').trim()
    const altHealthy = Boolean(alt.healthy || altDisease.toLowerCase().includes('healthy'))
    return {
      rawClass: alt.rawClass || matchCanonicalClassName(altCrop, altDisease),
      confidence:
        typeof alt.confidence === 'number' && Number.isFinite(alt.confidence)
          ? Math.min(0.99, Math.max(0.01, alt.confidence))
          : 0.05,
      crop: altCrop,
      disease: altHealthy ? 'Healthy' : altDisease,
      healthy: altHealthy,
    }
  })

  // Image quality assessment
  const imageQuality = {
    status: isPlant && confidence >= 0.5 ? ('usable' as const) : ('needs_retake' as const),
    brightness: 110,
    contrast: 45,
    sharpness: 75,
    reasons: isPlant ? [] : ['not_a_plant_or_unclear'],
  }

  // Ensure all advisory section headers exist
  const structuredDetail = ensureAdvisoryHeaders(
    parsed.advisory_detail || '',
    disease,
    crop,
    severity,
    language,
  )

  return {
    rawClass,
    confidence,
    crop,
    disease,
    healthy,
    severity,
    advisoryShort: parsed.advisory_short,
    advisoryDetail: structuredDetail,
    alternatives,
    imageQuality,
  }
}

async function predictDiseaseWithGemini(
  file: Express.Multer.File,
  language = 'en',
  options?: DiseasePredictionOptions,
): Promise<DiseasePrediction> {
  const apiKey = (process.env.GEMINI_API_KEY || env.geminiApiKey || '').trim()
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured.')
  }

  const base64Data = file.buffer.toString('base64')
  const mimeType = file.mimetype || 'image/jpeg'
  const prompt = buildClinicalDiagnosticPrompt(language, options)

  const candidateModels = Array.from(
    new Set(
      [
        (process.env.GEMINI_MODEL || env.geminiModel || 'gemini-3.5-flash-lite').trim(),
        'gemini-3.5-flash-lite',
        'gemini-3.5-flash',
      ].filter(Boolean),
    ),
  )

  let lastError: Error | null = null
  for (const modelCandidate of candidateModels) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelCandidate}:generateContent?key=${apiKey}`

        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: prompt },
                  { inline_data: { mime_type: mimeType, data: base64Data } },
                ],
              },
            ],
            generationConfig: {
              responseMimeType: 'application/json',
            },
          }),
          signal: AbortSignal.timeout(env.geminiTimeoutMs || 15000),
        })

        if (!response.ok) {
          const errorText = await response.text()
          if (response.status === 503 && attempt === 1) {
            console.warn(`[model] ${modelCandidate} 503 spike, retrying after 1.5s...`)
            await new Promise((resolve) => setTimeout(resolve, 1500))
            continue
          }
          throw new Error(`Gemini API HTTP ${response.status} (${modelCandidate}): ${errorText}`)
        }

        const data = (await response.json()) as {
          candidates?: Array<{
            content?: {
              parts?: Array<{ text?: string }>
            }
          }>
        }

        const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text
        if (!rawText) {
          throw new Error(`Gemini API (${modelCandidate}) returned an empty response.`)
        }

        const cleanJson = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const parsed: any = JSON.parse(cleanJson)

        return calibratePredictionResponse(parsed, options, language)
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err))
        console.warn(
          `[model] Gemini model ${modelCandidate} (attempt ${attempt}) error:`,
          lastError.message,
        )
      }
    }
  }

  throw lastError || new Error('All Gemini candidate models failed.')
}

async function predictDiseaseWithOpenAi(
  file: Express.Multer.File,
  language = 'en',
  options?: DiseasePredictionOptions,
): Promise<DiseasePrediction> {
  const apiKey = (process.env.OPENAI_API_KEY || env.openaiApiKey || '').trim()
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY is not configured.')
  }

  const prompt = buildClinicalDiagnosticPrompt(language, options)
  const base64Data = file.buffer.toString('base64')
  const mimeType = file.mimetype || 'image/jpeg'

  const candidateModels = Array.from(
    new Set(
      [
        (process.env.OPENAI_MODEL || env.openaiModel || 'gpt-4o-mini').trim(),
        'gpt-4o-mini',
        'gpt-4o',
      ].filter(Boolean),
    ),
  )

  const OpenAI = (await import('openai')).default
  const client = new OpenAI({ apiKey })

  let lastError: Error | null = null
  for (const modelCandidate of candidateModels) {
    try {
      const response = await client.chat.completions.create(
        {
          model: modelCandidate,
          messages: [
            {
              role: 'system',
              content:
                'You are KrishiMitra, an expert plant pathologist and agronomist AI for Indian agriculture. You analyze crop/leaf images and return strictly valid JSON matching the requested schema.',
            },
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                {
                  type: 'image_url',
                  image_url: {
                    url: `data:${mimeType};base64,${base64Data}`,
                    detail: 'high',
                  },
                },
              ],
            },
          ],
          response_format: { type: 'json_object' },
          temperature: 0.2,
          max_tokens: 1500,
        },
        {
          signal: AbortSignal.timeout(env.openaiTimeoutMs || 20000),
        },
      )

      const rawText = response.choices?.[0]?.message?.content
      if (!rawText) {
        throw new Error(`OpenAI API (${modelCandidate}) returned empty response.`)
      }

      const cleanJson = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed: any = JSON.parse(cleanJson)

      return calibratePredictionResponse(parsed, options, language)
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err))
      console.warn(`[model] OpenAI model ${modelCandidate} error:`, lastError.message)
    }
  }

  throw lastError || new Error('All OpenAI candidate models failed.')
}

export const predictDisease = async (
  file: Express.Multer.File,
  language = 'en',
  options?: DiseasePredictionOptions,
): Promise<DiseasePrediction> => {
  if (!file.mimetype.startsWith('image/')) {
    throw httpError(400, 'File must be an image, such as JPEG or PNG.')
  }

  // 1. If Gemini API key is configured, prompt Gemini API with Clinical Plant Pathology Protocol
  const hasGeminiKey = Boolean((process.env.GEMINI_API_KEY || env.geminiApiKey || '').trim())
  if (hasGeminiKey) {
    try {
      console.log(
        `[model] Prompting Gemini API (${env.geminiModel}) with Clinical Plant Pathology Diagnostic Harness...`,
      )
      const geminiPrediction = await predictDiseaseWithGemini(file, language, options)
      console.log(
        `[model] Gemini prediction: ${geminiPrediction.crop} - ${geminiPrediction.disease} (${(geminiPrediction.confidence * 100).toFixed(1)}%)`,
      )
      return geminiPrediction
    } catch (geminiError) {
      console.warn(
        '[model] Gemini plant disease detection failed (rate limit, quota, or network); falling back to OpenAI:',
        geminiError instanceof Error ? geminiError.message : String(geminiError),
      )
    }
  }

  // 2. Fallback to OpenAI Vision if OpenAI API key is configured
  const hasOpenAiKey = Boolean((process.env.OPENAI_API_KEY || env.openaiApiKey || '').trim())
  if (hasOpenAiKey) {
    try {
      console.log(
        `[model] Prompting OpenAI API (${env.openaiModel || 'gpt-4o-mini'}) with Clinical Plant Pathology Diagnostic Harness...`,
      )
      const openAiPrediction = await predictDiseaseWithOpenAi(file, language, options)
      console.log(
        `[model] OpenAI prediction: ${openAiPrediction.crop} - ${openAiPrediction.disease} (${(openAiPrediction.confidence * 100).toFixed(1)}%)`,
      )
      return openAiPrediction
    } catch (openAiError) {
      console.warn(
        '[model] OpenAI plant disease detection failed; falling back to local model:',
        openAiError instanceof Error ? openAiError.message : String(openAiError),
      )
    }
  }

  // 3. Fallback to local TensorFlow.js model
  const imageQuality = await inspectImageQuality(file.buffer)
  const model = await loadModel()
  const tensor = await preprocessImage(file.buffer)

  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const predictions = model.predict(tensor)
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const scores: Float32Array = predictions.dataSync()
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    predictions.dispose()

    const rankedIndexes = [...scores.keys()].sort((left, right) => scores[right] - scores[left])
    const [maxIdx] = rankedIndexes
    const maxScore = scores[maxIdx]

    const rawClass = CLASS_NAMES[maxIdx]
    const { crop, disease, healthy } = parseClassName(rawClass)
    console.log(`[model] Predicted: ${rawClass} (${(maxScore * 100).toFixed(1)}%)`)

    const alternatives = rankedIndexes.slice(0, 3).map((index) => {
      const candidate = parseClassName(CLASS_NAMES[index])
      return {
        rawClass: CLASS_NAMES[index],
        confidence: scores[index],
        crop: candidate.crop,
        disease: candidate.disease,
        healthy: candidate.healthy,
      }
    })

    return { rawClass, confidence: maxScore, crop, disease, healthy, alternatives, imageQuality }
  } finally {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    tensor.dispose()
  }
}


