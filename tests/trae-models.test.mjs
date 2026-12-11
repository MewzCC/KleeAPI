import test from 'node:test';
import assert from 'node:assert/strict';
import trae from '../klee-api/Klee-trae-web/provider.mjs';

test('Trae lists native models once and excludes custom templates, BYOK models and gateway references',async t=>{
  const rows=[
    {config_name:'deepseek-v4.1-flash',display_config:{display_name:'DeepSeek',is_custom_model:false},max_input_tokens:128000,config_switch:true},
    {config_name:'deepseek-v4.1-flash',display_config:{display_name:'Duplicate'}},
    {config_name:'vendor/native-model',display_config:{display_name:'Native vendor model'}},
    {config_name:'custom_model_placeholder',display_config:{is_custom_model:false}},
    {config_name:'custom_model_deepseek_chat',display_config:{is_custom_model:false},custom_models:{}},
    {config_name:'deepseek-ai/DeepSeek-V4-Flash',display_config:{is_custom_model:true}},
    {config_name:'Klee-T/cn/deepseek-v4.1-flash'},
    {config_name:'Klee-W/cn/deepseek-v4.1-flash'},
    {config_name:'trae/cn/native-model'},
    {config_name:'auto/rimtalk'},
    {config_name:'disabled-native',config_switch:false},
    {config_name:'hidden-native',is_invisible_to_user:true},
    {config_name:'   '},{config_name:42},null,
  ];
  t.mock.method(globalThis,'fetch',async target=>{
    assert.equal(new URL(target).pathname,'/api/ide/v1/get_detail_param');
    return Response.json({config_info_list:rows});
  });
  assert.deepEqual(await trae.models({accessToken:'fixture-token'}),[
    {id:'deepseek-v4.1-flash',name:'DeepSeek',context_length:128000},
    {id:'vendor/native-model',name:'Native vendor model'},
  ]);
});

test('a Trae directory containing only custom models cannot claim native availability',async t=>{
  t.mock.method(globalThis,'fetch',async()=>Response.json({config_info_list:[{config_name:'custom_model_placeholder'},{config_name:'custom-name',display_config:{is_custom_model:true}}]}));
  await assert.rejects(trae.models({accessToken:'fixture-token'}),/模型目录为空/);
});
