import type {ChatAttachment} from './contracts';
export function attachmentReadiness(attachment:Pick<ChatAttachment,'kind'|'name'>):'text_ready'|'requires_skill'|'image'|'unsupported'{
 if(attachment.kind==='text')return 'text_ready';
 if(attachment.kind==='image')return 'image';
 return /\.(pdf|docx|xlsx)$/i.test(attachment.name)?'requires_skill':'unsupported';
}
