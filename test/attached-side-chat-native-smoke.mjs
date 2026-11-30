import {resolve} from 'node:path';
import {attachedThreadProbe} from '../attached-thread-probe.mjs';
console.log(JSON.stringify(await attachedThreadProbe(resolve(process.argv[2]))));
