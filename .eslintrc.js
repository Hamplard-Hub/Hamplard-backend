module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2021,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint/eslint-plugin', 'prettier'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    // Turns off every stylistic rule that would conflict with Prettier.
    'prettier',
  ],
  env: {
    node: true,
    jest: true,
  },
  ignorePatterns: ['.eslintrc.js', 'dist/', 'coverage/', 'node_modules/'],
  overrides: [
    // Issues #602/#603: the courses and enrollments modules are typed
    // end-to-end (DTOs + Prisma payload types), so `any` is now a hard error
    // there. Spec files are excluded — test doubles may use loose types.
    {
      files: ['src/modules/courses/**/*.ts', 'src/modules/enrollments/**/*.ts'],
      excludedFiles: ['**/*.spec.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
      },
    },
  ],
  rules: {
    // Formatting is owned by Prettier (`npm run format` / `npm run format:check`).
    // It is not enforced through ESLint yet so that lint can pass without a
    // repo-wide reformat; flip this to 'error' once the codebase is formatted.
    'prettier/prettier': 'off',

    // NestJS conventions used throughout the codebase.
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-explicit-any': 'off',

    // Existing code relies on these patterns; surface them as warnings
    // instead of failing the build.
    '@typescript-eslint/no-unused-vars': [
      'warn',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_', ignoreRestSiblings: true },
    ],
    '@typescript-eslint/no-var-requires': 'warn',
    '@typescript-eslint/no-this-alias': 'warn',
    '@typescript-eslint/ban-types': 'warn',
    '@typescript-eslint/ban-ts-comment': 'warn',
    '@typescript-eslint/no-non-null-asserted-optional-chain': 'warn',
    '@typescript-eslint/no-namespace': 'warn',
    'no-case-declarations': 'warn',
    'no-empty': 'warn',
    'no-useless-escape': 'warn',
    'no-prototype-builtins': 'warn',
    'no-constant-condition': 'warn',
    'no-control-regex': 'warn',
    'no-async-promise-executor': 'warn',
    'no-inner-declarations': 'warn',
    'no-fallthrough': 'warn',
    'no-useless-catch': 'warn',
    'no-extra-boolean-cast': 'warn',
    'no-unsafe-optional-chaining': 'warn',
    'no-empty-pattern': 'warn',
    'no-self-assign': 'warn',
    'prefer-const': 'warn',

    // Issue #592: every Prisma `findMany` must be bounded with `take` (or
    // paginated). A call that genuinely needs every row — a transaction over
    // one record's children, a small admin config table, a report aggregate —
    // must say why on the line above:
    //   // eslint-disable-next-line no-restricted-syntax -- bounded: <reason>
    // Reported as a warning while the remaining legacy call sites are audited.
    'no-restricted-syntax': [
      'warn',
      {
        selector:
          "CallExpression[callee.property.name='findMany']:not(:has(> ObjectExpression > Property[key.name='take']))",
        message:
          'Unbounded findMany: add `take` (or cursor/offset pagination), or justify it with ' +
          '`// eslint-disable-next-line no-restricted-syntax -- bounded: <reason>` (issue #592).',
      },
    ],
  },
  overrides: [
    {
      // Enforce strict `any` ban in the auth module (issue #601).
      // Test files in this module are excluded so mocks can still use `any`.
      files: ['src/modules/auth/**/*.ts'],
      excludedFiles: ['src/modules/auth/**/*.spec.ts', 'src/modules/auth/**/*.integration.spec.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'error',
      },
    },
  ],
  overrides: [
    {
      // Tests, one-off scripts and admin bulk exports may read whole tables.
      files: [
        '**/*.spec.ts',
        'test/**/*.ts',
        'src/scripts/**/*.ts',
        'src/modules/privacy/data-export.service.ts',
        'src/modules/backups/backups.service.ts',
      ],
      rules: {
        'no-restricted-syntax': 'off',
      },
    },
  ],
};
