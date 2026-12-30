module.exports = {
  root: true,
  env: { browser: true, es2020: true },
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:react-hooks/recommended',
  ],
  ignorePatterns: ['/dist/', '/dist-ssr/', '/dist-electron/', '/release/', '/output/', '/coverage/', '.eslintrc.cjs'],
  parser: '@typescript-eslint/parser',
  plugins: ['react-refresh'],
  overrides: [
    {
      files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'scripts/**/*.ts', 'vite.config.ts'],
      env: { node: true, browser: false },
    },
    {
      files: ['src/**/*.{ts,tsx}'],
      rules: { 'no-console': ['error', { allow: ['warn', 'error'] }] },
    },
  ],
  rules: {
    'react-refresh/only-export-components': [
      'warn',
      { allowConstantExport: true },
    ],
    // 未使用变量允许 _ 前缀参数
    '@typescript-eslint/no-unused-vars': ['error', {
      'argsIgnorePattern': '^_',
      'varsIgnorePattern': '^_',
    }],
  },
}
