/** Public model metadata, keyed by the server-pinned model, never caller input. */
const models = new Map<string, { expires: number; images: boolean }>();

export async function freeAgentModelTakesImages(model: string): Promise<boolean> {
  const cached = models.get(model);
  if (cached && cached.expires > Date.now()) return cached.images;
  try {
    const response = await fetch(`https://openrouter.ai/api/v1/models/${model}/endpoints`);
    if (!response.ok) return false;
    const payload = await response.json() as { data?: { architecture?: { input_modalities?: unknown } } };
    const input = payload.data?.architecture?.input_modalities;
    const images = Array.isArray(input) && input.includes('image');
    if (models.size >= 100) models.clear();
    models.set(model, { expires: Date.now() + 5 * 60_000, images });
    return images;
  } catch {
    return false;
  }
}
