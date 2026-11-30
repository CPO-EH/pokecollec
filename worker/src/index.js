// Relais Cloudflare Worker : reçoit la photo d'une carte depuis l'appli, demande à Claude
// de lire le nom / numéro / langue, et renvoie le résultat. La clé API reste ici, côté serveur.
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';

const MODEL = 'claude-haiku-5-5';
const MAX_IMAGE_BASE64 = 1_500_000; // ~1,1 Mo d'image : largement assez pour une carte en 1000 px

const CardSchema = z.object({
  is_pokemon_card: z.boolean().describe('true si l\'image montre bien une carte du JCC Pokémon'),
  name: z.string().describe('Nom de la carte tel qu\'imprimé (ex. "Ponyta", "Dracaufeu-ex", "Pikachu V"), sans "PV/HP" ni le stade'),
  english_name: z.string().describe('Nom anglais officiel de la carte si tu le connais (ex. "Ponyta", "Charizard ex"), sinon chaîne vide'),
  number: z.string().describe('Numéro de la carte dans l\'extension, avant la barre (ex. "077" pour "077/165"), ou code promo (ex. "SWSH050"). Chaîne vide si illisible'),
  total: z.string().describe('Nombre après la barre (ex. "165" pour "077/165"). Chaîne vide s\'il n\'y en a pas'),
  set_code: z.string().describe('Code d\'extension imprimé en bas (ex. "MEW", "PAR", "SVI"), chaîne vide si absent'),
  language: z.enum(['fr', 'en', 'de', 'es', 'it', 'pt', 'ja', 'other']).describe('Langue du texte imprimé sur la carte'),
  confidence: z.enum(['high', 'medium', 'low']).describe('Confiance globale dans la lecture'),
});

const SYSTEM = `Tu lis des photos de cartes du jeu de cartes à collectionner Pokémon pour une appli de collection.
Extrais exactement ce qui est imprimé : le nom de la carte (en haut), le numéro et le total en bas (format "077/165"),
le code d'extension et la langue du texte de la carte. Le nom doit être recopié dans la langue de la carte, avec les
suffixes qui en font partie (ex, EX, GX, V, VMAX, VSTAR). Pour la langue, fie-toi aux mots imprimés
(PV/Faiblesse = français, HP/Weakness = anglais, KP/Schwäche = allemand, PS/Debilidad = espagnol, PS/Debolezza = italien,
PS/Fraqueza = portugais, caractères japonais = japonais) et au code langue imprimé près du numéro s'il existe.
Si un élément est illisible, laisse le champ vide et baisse la confiance plutôt que d'inventer.`;

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] || '',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/identify') return json({ error: 'not_found' }, 404);

    // Code d'accès partagé avec l'appli : empêche des inconnus d'utiliser le relais (et ta clé).
    if (!env.APP_TOKEN || request.headers.get('X-App-Token') !== env.APP_TOKEN) {
      return json({ error: 'unauthorized', message: 'Code d\'accès invalide' }, 401);
    }

    let image;
    try {
      ({ image } = await request.json());
    } catch {
      return json({ error: 'bad_request', message: 'JSON invalide' }, 400);
    }
    if (typeof image !== 'string' || !image.length || image.length > MAX_IMAGE_BASE64) {
      return json({ error: 'bad_request', message: 'Image absente ou trop grande' }, 400);
    }

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const response = await client.messages.parse({
        model: MODEL,
        max_tokens: 4000,
        system: SYSTEM,
        output_config: { effort: 'low', format: zodOutputFormat(CardSchema) },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image } },
              { type: 'text', text: 'Lis cette carte.' },
            ],
          },
        ],
      });
      if (response.stop_reason === 'refusal') {
        return json({ error: 'refusal', message: 'Lecture refusée par le modèle' }, 422);
      }
      if (!response.parsed_output) {
        return json({ error: 'unparsed', message: `Réponse illisible (${response.stop_reason})` }, 502);
      }
      return json({ card: response.parsed_output, usage: response.usage });
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) {
        return json({ error: 'server_key', message: 'Clé API Anthropic invalide côté relais' }, 500);
      }
      if (error instanceof Anthropic.RateLimitError) {
        return json({ error: 'rate_limited', message: 'Trop de demandes, réessayez dans un instant' }, 429);
      }
      if (error instanceof Anthropic.BadRequestError) {
        return json({ error: 'bad_request', message: error.message }, 400);
      }
      if (error instanceof Anthropic.APIError) {
        return json({ error: 'api_error', message: `Erreur API ${error.status}` }, 502);
      }
      return json({ error: 'internal', message: String(error?.message || error) }, 500);
    }
  },
};
