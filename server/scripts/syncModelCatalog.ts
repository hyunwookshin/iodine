/**
 * Writes src/services/modelCatalog.generated.ts from client/src/providers.ts, the source of
 * truth for model IDs. The server can't import client files (it compiles with rootDir "src"
 * and ships only server/dist), so it gets this generated copy instead.
 *
 * Run with `npm run sync-models --workspace=server`. tests/modelCatalog.test.ts fails when
 * the generated file is out of date.
 */
import fs from 'fs';
import path from 'path';
import { PROVIDERS } from '../../client/src/providers';

export const GENERATED_CATALOG_PATH = path.join(__dirname, '..', 'src', 'services', 'modelCatalog.generated.ts');

export function renderModelCatalog(): string {
  const entries = PROVIDERS.flatMap(provider =>
    provider.models.map(model =>
      `  { provider: ${JSON.stringify(provider.id)}, model: ${JSON.stringify(model.id)}, label: ${JSON.stringify(model.label)} },`,
    ),
  );
  return [
    '// Generated from client/src/providers.ts by `npm run sync-models --workspace=server`. Do not edit by hand.',
    '',
    'export interface ProviderModelEntry {',
    '  provider: string;',
    '  model: string;',
    '  label: string;',
    '}',
    '',
    '/** Every chat model in the picker, in picker order (provider order, then model order). */',
    'export const PROVIDER_MODEL_CATALOG: readonly ProviderModelEntry[] = [',
    ...entries,
    '];',
    '',
  ].join('\n');
}

if (require.main === module) {
  fs.writeFileSync(GENERATED_CATALOG_PATH, renderModelCatalog(), 'utf-8');
  console.log(`Wrote ${path.relative(process.cwd(), GENERATED_CATALOG_PATH)}`);
}
