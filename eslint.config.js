import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  { ignores: ['dist/**', '.local/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ['**/*.ts', '**/*.tsx', '**/*.js'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  { files: ['ci/authenticated-browser-linux-ci.mjs'], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
);
