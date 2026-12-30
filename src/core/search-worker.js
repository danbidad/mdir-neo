import {parentPort, workerData} from 'node:worker_threads';

const {namePattern, contentPattern, caseSensitive} = workerData;
const flags = caseSensitive ? 'u' : 'iu';
let nameRegex;
let contentRegex;

try {
  if (namePattern !== undefined) nameRegex = new RegExp(namePattern, flags);
  if (contentPattern !== undefined) contentRegex = new RegExp(contentPattern, flags);
  parentPort.postMessage({value: true});
} catch (error) {
  parentPort.postMessage({error: {code: 'EINVAL', message: error.message}});
}

parentPort.on('message', ({name, lines}) => {
  if (name !== undefined) {
    parentPort.postMessage({value: nameRegex.test(name)});
    return;
  }

  for (let index = 0; index < lines.length; index++) {
    const match = contentRegex.exec(lines[index]);
    if (match) {
      parentPort.postMessage({value: {index, column: match.index + 1}});
      return;
    }
  }
  parentPort.postMessage({value: null});
});
