import {stageRelease} from '../../scripts/build-release.mjs';
import {root} from '../../klee-api/app/config.mjs';
await stageRelease({source:root,destination:'/release',platform:'linux',arch:process.arch});
