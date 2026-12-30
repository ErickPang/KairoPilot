import {describe,expect,it} from 'vitest';
import {attachmentReadiness} from './attachmentReadiness';
describe('attachment content readiness',()=>{
 it('never marks binary office or PDF metadata as parsed content',()=>{
  for(const name of ['report.PDF','report.docx','table.xlsx'])expect(attachmentReadiness({kind:'file',name})).toBe('requires_skill');
  expect(attachmentReadiness({kind:'file',name:'legacy.xls'})).toBe('unsupported');
  expect(attachmentReadiness({kind:'text',name:'data.csv'})).toBe('text_ready');
  expect(attachmentReadiness({kind:'image',name:'scan.png'})).toBe('image');
 });
});
