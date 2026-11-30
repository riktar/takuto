import tseslint from 'typescript-eslint';

const noClientDispatch = ['enqueue','dispatchNext','execute'].map(property => ({
  property, message: 'Function calls on the compatible surface are data for the client, never worker steps.',
}));

export default [
  ...tseslint.configs.recommended,
  {
    files: ['src/{responses,response-output,generation,provider-adapters,function-stream,model}.ts'],
    rules: {'no-restricted-properties': ['error', ...noClientDispatch]},
  },
  {
    files: ['src/responses.ts'],
    rules: {
      'no-restricted-properties': ['error', ...noClientDispatch, ...['start','startTurn'].map(property => ({
        property, message: 'Use startResponse to bind the published response to its session in the admission transaction.',
      }))],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "Property:matches([key.name='parameters'], [key.value='parameters']) > ObjectExpression > Property:matches([key.name='$async'], [key.value='$async'])[value.value=true]",
        message: 'Tool parameter schemas must be synchronous. Validate before dispatch.',
      }, {
        selector: "CallExpression[callee.object.name='tools'][callee.property.name='execute'][arguments.length<2]",
        message: 'Pass the worker cancellation signal when dispatching a tool step.',
      }, {
        selector: "CallExpression[callee.property.name='claim'][arguments.length<3]",
        message: 'Runtime queue claims must supply the configured concurrency limit.',
      }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/runner-process.ts'],
    rules: {
      'no-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-imports': ['error', {paths: ['child_process','node:child_process'].map(name => ({name, message: 'Host process execution belongs in the fixed Git/Docker runner boundary.'}))}],
    },
  },
];
