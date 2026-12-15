import {describe,it,expect,vi} from 'vitest';
import {createLLMProvider} from './provider';
import {modelToProviderConfig,providerToModelConfig} from '../../store/configModelPersistence';
import {ModelConfigInputSchema} from '../../bridge/ipc/configValidation';

describe('model-specific declarations',()=>{
 it('does not silently submit text when an image cannot be read',async()=>{
  const provider=createLLMProvider({provider:'custom',apiKey:'synthetic',baseUrl:'https://fixture.invalid',model:'m',capabilities:{images:'supported',tools:'supported'}});
  const internal=provider as unknown as {client:{chat:{completions:{create:ReturnType<typeof vi.fn>}}}};
  internal.client.chat.completions.create=vi.fn();
  await expect(provider.complete({messages:[{role:'user',content:'inspect',attachments:[{id:'a',kind:'image',storedPath:''} as never]}]})).rejects.toThrow('IMAGE_ATTACHMENT_UNAVAILABLE');
  expect(internal.client.chat.completions.create).not.toHaveBeenCalled();
 });
 it('preserves declarations through IPC validation and storage mapping without claiming tested support',()=>{
  const model=ModelConfigInputSchema.parse({id:'fixture',name:'fixture',provider:'custom',apiKey:'synthetic',baseUrl:'https://fixture.invalid/v1',model:'m',availableModels:[{id:'m',name:'m',capabilities:{images:'supported',tools:'unsupported'}}]});
  expect(providerToModelConfig('fixture',modelToProviderConfig(model),'m').capabilities).toEqual({images:'supported',tools:'unsupported'});
 });
 it('rejects unknown image capability and unsupported tools before any provider request',async()=>{
  const provider=createLLMProvider({provider:'custom',apiKey:'synthetic',baseUrl:'https://fixture.invalid',model:'m',capabilities:{images:'unknown',tools:'unsupported'}});
  const internal=provider as unknown as {client:{chat:{completions:{create:ReturnType<typeof vi.fn>}}}};
  internal.client.chat.completions.create=vi.fn();
  await expect(provider.complete({messages:[{role:'user',content:'inspect',attachments:[{id:'a',kind:'image'} as never]}]})).rejects.toThrow('MODEL_IMAGES_UNVERIFIED');
  await expect(provider.complete({messages:[],tools:[{name:'read'} as never]})).rejects.toThrow('MODEL_TOOLS_UNSUPPORTED');
  expect(internal.client.chat.completions.create).not.toHaveBeenCalled();
  expect(provider.getCapabilities().multimodalInput).toBe(false);
 });
});
