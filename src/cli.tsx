#!/usr/bin/env node
import {createRequire} from 'node:module';
import {Text, render, useApp} from 'ink';
import {useEffect} from 'react';
import {splashArt} from './splash-art.js';

const {name, version} = createRequire(import.meta.url)('../package.json') as {
  name: string;
  version: string;
};

function Bootstrap() {
  const {exit} = useApp();
  useEffect(() => {
    exit();
  }, [exit]);

  return <Text>{`${splashArt}\n\n${name} ${version}`}</Text>;
}

const command = process.argv[2];
if (command === 'serve' || command === 'serve-reference') {
  const {serveReference} = await import('./reference-server.js');
  serveReference();
} else {
  await render(<Bootstrap />, {interactive: false}).waitUntilExit();
}
