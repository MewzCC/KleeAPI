import test from 'node:test';
import assert from 'node:assert/strict';
import {canTestHealthModel,matchingHealthModels,filteredHealthModels,healthCounts} from '../frontend/src/modules/model-health.ts';

test('model status filters and counts use the searched platform subset and retain disabled failures',()=>{
  const models=[{id:'Klee-T/cn/deepseek',name:'DeepSeek',platform:'trae',status:'available',enabled:true},{id:'Klee-W/cn/deepseek',name:'DeepSeek',platform:'workbuddy',status:'failed',enabled:false},{id:'Klee-C/gpt',name:'GPT',platform:'codex',status:'unknown',enabled:false}];
  const matches=matchingHealthModels(models,'DEEPSEEK','all');
  assert.deepEqual(healthCounts(matches),{all:2,available:1,failed:1,enabled:1,unknown:0});
  assert.equal(filteredHealthModels(matches,'failed')[0].enabled,false);
  assert.equal(filteredHealthModels(models,'enabled').length,1);
  assert.equal(matchingHealthModels(models,'deepseek','trae').length,1);
});

test('batch selection permits failed and unknown models but excludes active, queued and ineligible paths',()=>{
  const model={id:'Klee-T/cn/demo',status:'failed',testable:true};
  assert.equal(canTestHealthModel(model),true);
  assert.equal(canTestHealthModel({...model,status:'unknown'}),true);
  assert.equal(canTestHealthModel({...model,status:'testing'}),false);
  assert.equal(canTestHealthModel(model,new Set([model.id])),false);
  assert.equal(canTestHealthModel({...model,testable:false}),false);
  assert.equal(canTestHealthModel({...model,testable:false}),false);
});
