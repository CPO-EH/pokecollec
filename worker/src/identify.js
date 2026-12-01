// Lecture d'une carte par Claude (photo → nom, numéro, langue…).
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { HttpError } from './auth.js';

const MODEL = 'claude-haiku-5-5';
export const MAX_IMAGE_BASE64 = 1_500_000; // ~1,1 Mo d'image : largement assez pour une carte en 1000 px

const CardSchema = z.object({
  is_pokemon_card: z.boolean().describe('true si l\'image montre bien une carte du JCC Pokémon'),
  name: z.string().describe('Nom de la carte tel qu\'imprimé (ex. "Ponyta", "Dracaufeu-ex", "Pikachu V"), sans "PV/HP" ni le stade'),
  english_name: z.string().describe('Nom anglais officiel de la carte si tu le connais (ex. "Ponyta", "Charizard ex"), sinon chaîne vide'),
  number: z.string().describe('Numéro de la carte dans l\'extension, avant la barre (ex. "077" pour "077/165"), ou code promo (ex. "SWSH050"). Chaîne vide si illisible'),
  total: z.string().describe('Nombre après la barre (ex. "165" pour "077/165"). Chaîne vide s\'il n\'y en a pas'),
  set_code: z.string().describe('Code d\'extension imprimé en bas (ex. "MEW", "PAR", "SVI", "SM12a", "S4a", "CBB6C"), sans la lettre de régulation ; chaîne vide si absent'),
  language: z.enum(['fr', 'en', 'de', 'es', 'it', 'pt', 'ja', 'zh-cn', 'zh-tw', 'other']).describe('Langue du texte imprimé sur la carte'),
  confidence: z.enum(['high', 'medium', 'low']).describe('Confiance globale dans la lecture'),
});

const SYSTEM = `Tu lis des photos de cartes du jeu de cartes à collectionner Pokémon pour une appli de collection.
Extrais exactement ce qui est imprimé : le nom de la carte (en haut), le numéro et le total en bas (format "077/165"),
le code d'extension et la langue du texte de la carte. Le nom doit être recopié dans la langue de la carte, avec les
suffixes qui en font partie (ex, EX, GX, V, VMAX, VSTAR). Pour la langue, fie-toi aux mots imprimés
(PV/Faiblesse = français, HP/Weakness = anglais, KP/Schwäche = allemand, PS/Debilidad = espagnol, PS/Debolezza = italien,
PS/Fraqueza = portugais, kana japonais = japonais, chinois simplifié (ex. 宝石包, 弱点, 撤退) = zh-cn,
chinois traditionnel (ex. 寶石包, 弱點) = zh-tw ; les codes d'extension chinois simplifiés finissent souvent par "C",
ex. CBB6C, CSV8C) et au code langue imprimé près du numéro s'il existe.
Cartes japonaises : recopie le nom en katakana exactement, collé à son suffixe en caractères latins normaux
(ex. "リザードンVMAX", "ミュウツーex", "ピカチュウV"), sans espace. Le code d'extension est imprimé en bas à gauche
(ex. "S4a", "SV2a", "SM12a", "s8b") : recopie-le sans la lettre de régulation qui l'accompagne (le "D", "E", "F" ou "G"
dans un petit cadre) ; le numéro est au format "020/190" à côté.
Si un élément est illisible, laisse le champ vide et baisse la confiance plutôt que d'inventer.`;

// Carte gradée (« slab ») : on lit l'étiquette de la société de gradation.
const SlabSchema = z.object({
  is_graded_slab: z.boolean().describe('true si l\'image montre une carte Pokémon dans un boîtier de gradation avec étiquette'),
  company: z.enum(['PSA', 'PCA', 'CGC', 'BGS', 'SGC', 'CCC', 'TAG', 'ACE', 'AGS', 'NXR', 'Collect Aura', 'other']).describe('Société de gradation (BGS = Beckett)'),
  company_name: z.string().describe('Nom de la société tel qu\'imprimé sur l\'étiquette (utile si "other")'),
  grade: z.string().describe('Note principale telle qu\'imprimée, ex. "10", "9.5", "9", "8". Chaîne vide si illisible'),
  grade_label: z.string().describe('Mention imprimée avec la note, ex. "GEM MT", "MINT", "PRISTINE", "BLACK LABEL", "NM-MT". Chaîne vide sinon'),
  cert_number: z.string().describe('Numéro de certification / série imprimé sur l\'étiquette, chiffres uniquement si possible'),
  subgrades: z.object({
    centering: z.string(), corners: z.string(), edges: z.string(), surface: z.string(),
  }).describe('Sous-notes (surtout BGS / CGC / TAG) ; chaînes vides si absentes'),
  card_name: z.string().describe('Nom de la carte tel qu\'imprimé sur l\'étiquette ou la carte (langue de la carte)'),
  english_name: z.string().describe('Nom anglais officiel de la carte si connu, sinon chaîne vide'),
  set_name: z.string().describe('Nom ou code d\'extension imprimé sur l\'étiquette (ex. "151", "TEAM UP", "SV3.5"), chaîne vide sinon'),
  number: z.string().describe('Numéro de la carte dans l\'extension (ex. "006" ou "#006"), sans le total ; chaîne vide si absent'),
  total: z.string().describe('Total de l\'extension si visible sur la carte (après la barre), sinon chaîne vide'),
  year: z.string().describe('Année imprimée sur l\'étiquette, sinon chaîne vide'),
  language: z.enum(['fr', 'en', 'de', 'es', 'it', 'pt', 'ja', 'zh-cn', 'zh-tw', 'other']).describe('Langue de la carte (l\'étiquette mentionne souvent "JAPANESE", "FRENCH"…)'),
  confidence: z.enum(['high', 'medium', 'low']),
});

const SLAB_SYSTEM = `Tu lis des photos de cartes Pokémon gradées (dans un boîtier scellé, « slab ») pour une appli de collection.
Lis l'étiquette : société (PSA, PCA, CGC, Beckett/BGS, SGC, CCC, TAG, ACE, AGS, NXR, Collect Aura…), note, mention
(GEM MT, PRISTINE, BLACK LABEL…), numéro de certification, sous-notes éventuelles, nom de la carte, extension, numéro et année.
Pour la langue de la carte, regarde l'étiquette (JAPANESE, FRENCH, GERMAN…) et le texte de la carte.
Recopie exactement ce qui est imprimé ; si un élément est illisible, laisse-le vide et baisse la confiance.`;

async function askClaude(env, image, system, schema, prompt) {
  if (typeof image !== 'string' || !image.length || image.length > MAX_IMAGE_BASE64) {
    throw new HttpError(400, 'bad_request', 'Image absente ou trop grande');
  }
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let response;
  try {
    response = await client.messages.parse({
      model: MODEL,
      max_tokens: 4000,
      system,
      output_config: { effort: 'low', format: zodOutputFormat(schema) },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
            { type: 'text', text: prompt },
          ],
        },
      ],
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) throw new HttpError(500, 'server_key', 'Clé API Anthropic invalide côté serveur');
    if (error instanceof Anthropic.RateLimitError) throw new HttpError(429, 'rate_limited', 'Trop de demandes, réessayez dans un instant');
    if (error instanceof Anthropic.BadRequestError) throw new HttpError(400, 'bad_request', error.message);
    if (error instanceof Anthropic.APIError) throw new HttpError(502, 'api_error', `Erreur API ${error.status}`);
    throw error;
  }
  if (response.stop_reason === 'refusal') throw new HttpError(422, 'refusal', 'Lecture refusée par le modèle');
  if (!response.parsed_output) throw new HttpError(502, 'unparsed', `Réponse illisible (${response.stop_reason})`);
  return { result: response.parsed_output, usage: response.usage };
}

export async function readCard(env, image) {
  const { result, usage } = await askClaude(env, image, SYSTEM, CardSchema, 'Lis cette carte.');
  return { card: result, usage };
}

export async function readSlab(env, image) {
  const { result, usage } = await askClaude(env, image, SLAB_SYSTEM, SlabSchema, 'Lis cette carte gradée et son étiquette.');
  return { slab: result, usage };
}
