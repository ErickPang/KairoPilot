import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { AppNotice, FetchModelsResult, ModelConfig, ProviderCapabilitySnapshot } from '../../types';
import { IconArrowLeft, IconRefresh, IconChevronDown, IconCheck, IconCpu } from '../Icons';
import { Select, type SelectOption } from '../Select';
import { OllamaManager } from './OllamaManager';
import { useTranslation } from '../../hooks/useTranslation';
import { createErrorNotice, createSuccessNotice } from '../../hooks/errorUtils';

interface ModelEditorProps {
  editingModel: ModelConfig;
  setEditingModel: (model: ModelConfig) => void;
  isEditingExisting: boolean;
  isSaving?: boolean;
  onClearNotice: () => void;
  onReportNotice: (notice: AppNotice) => void;
  onDescribeProvider: (model: ModelConfig) => Promise<ProviderCapabilitySnapshot | null>;
  onFetchModels: (model: ModelConfig) => Promise<FetchModelsResult>;
  onSave: () => void;
  onCancel: () => void;
}

const PROVIDER_DEFAULT_BASE_URLS: Partial<Record<ModelConfig['provider'], string>> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  kimi: 'https://api.moonshot.cn/v1',
  qianwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  ollama: 'http://localhost:11434/v1',
  custom: 'https://api.openai.com/v1'
};

export const ModelEditor = memo(function ModelEditor({ 
  editingModel, 
  setEditingModel, 
  isEditingExisting,
  isSaving = false,
  onClearNotice,
  onReportNotice,
  onDescribeProvider,
  onFetchModels, 
  onSave, 
  onCancel 
}: ModelEditorProps) {
  const { t } = useTranslation();
  const [providerSnapshot, setProviderSnapshot] = useState<ProviderCapabilitySnapshot | null>(null);
  const [isLoadingProviderSnapshot, setIsLoadingProviderSnapshot] = useState(false);
  const canFetchModels = Boolean(providerSnapshot?.capabilities.modelListing) && editingModel.baseUrl.trim().length > 0;
  const [isModelDropdownOpen, setIsModelDropdownOpen] = useState(false);
  const [activeModelIndex, setActiveModelIndex] = useState(-1);
  const [modelDropdownPlacement, setModelDropdownPlacement] = useState<'top' | 'bottom'>('bottom');
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const listRequest = useRef(0);
  useEffect(() => {
    listRequest.current += 1; setAvailableModels([]);
    return () => { listRequest.current += 1; };
  }, [editingModel.id, editingModel.provider, editingModel.baseUrl, editingModel.apiKey]);
  const [manualModelId, setManualModelId] = useState('');
  const modelDropdownRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (isSaving) setIsModelDropdownOpen(false); }, [isSaving]);
  const selectedModelIds = useMemo(
    () => (editingModel.availableModels && editingModel.availableModels.length > 0)
      ? editingModel.availableModels.map(item => item.id)
      : (editingModel.model ? [editingModel.model] : []),
    [editingModel.availableModels, editingModel.model]
  );
  const selectableModels = useMemo(
    () => Array.from(new Set([
      ...selectedModelIds,
      ...availableModels,
      ...(editingModel.model ? [editingModel.model] : [])
    ])),
    [availableModels, editingModel.model, selectedModelIds]
  );

  useEffect(() => {
    if (!isModelDropdownOpen) {
      return;
    }
    const handleClickOutside = (event: MouseEvent) => {
      if (modelDropdownRef.current && !modelDropdownRef.current.contains(event.target as Node)) {
        setIsModelDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isModelDropdownOpen]);

  useEffect(() => {
    if (!isModelDropdownOpen) {
      return;
    }
    const updatePlacement = () => {
      const trigger = modelTriggerRef.current;
      if (!trigger) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const spaceAbove = rect.top;
      const spaceBelow = window.innerHeight - rect.bottom;
      const requiredSpace = 260;
      if (spaceBelow < requiredSpace && spaceAbove > spaceBelow) {
        setModelDropdownPlacement('top');
        return;
      }
      setModelDropdownPlacement('bottom');
    };
    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    window.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      window.removeEventListener('scroll', updatePlacement, true);
    };
  }, [isModelDropdownOpen]);

  useEffect(() => {
    if (!isModelDropdownOpen) {
      setActiveModelIndex(-1);
      return;
    }
    const selectedIndex = selectableModels.findIndex(id => selectedModelIds.includes(id));
    setActiveModelIndex(selectedIndex >= 0 ? selectedIndex : (selectableModels.length > 0 ? 0 : -1));
  }, [isModelDropdownOpen, selectableModels, selectedModelIds]);

  const providerOptions: SelectOption[] = [
    { value: 'openai', label: 'OpenAI' },
    { value: 'openrouter', label: 'OpenRouter' },
    { value: 'anthropic', label: t('config.providerAnthropicUnavailable'), description: t('config.providerAnthropicHelp'), disabled: true },
    { value: 'deepseek', label: 'DeepSeek' },
    { value: 'zhipu', label: '智谱 (Zhipu)' },
    { value: 'kimi', label: 'Kimi (Moonshot)' },
    { value: 'qianwen', label: '通义千问 (Qianwen)' },
    { value: 'ollama', label: 'Ollama (Local)' },
    { value: 'custom', label: t('config.providerCustom') }
  ];

  useEffect(() => {
    let cancelled = false;
    setIsLoadingProviderSnapshot(true);
    void onDescribeProvider(editingModel)
      .then((snapshot) => {
        if (!cancelled) {
          setProviderSnapshot(snapshot);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingProviderSnapshot(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [editingModel, onDescribeProvider]);

  const handleProviderChange = (value: string) => {
    const provider = value as ModelConfig['provider'];
    const previousDefaultBaseUrl = PROVIDER_DEFAULT_BASE_URLS[editingModel.provider];
    const nextDefaultBaseUrl = PROVIDER_DEFAULT_BASE_URLS[provider] || '';
    const shouldReplaceBaseUrl = !editingModel.baseUrl.trim()
      || (previousDefaultBaseUrl ? editingModel.baseUrl.trim() === previousDefaultBaseUrl : false);
    setEditingModel({
      ...editingModel,
      provider,
      baseUrl: shouldReplaceBaseUrl ? nextDefaultBaseUrl : editingModel.baseUrl
    });
  };

  const baseUrlProtocolNotice = useMemo(() => {
    if (!providerSnapshot) {
      return null;
    }
    if (providerSnapshot.protocol === 'native') {
      return {
        tone: providerSnapshot.supported ? 'warning' : 'muted',
        message: providerSnapshot.supported
          ? t('config.baseUrlNoticeAnthropic')
          : providerSnapshot.notes || t('config.baseUrlNoticeNativePending')
      };
    }
    return {
      tone: 'info',
      message: editingModel.provider === 'custom'
        ? t('config.baseUrlNoticeCustomOpenAICompatible')
        : t('config.baseUrlNoticeOpenAICompatible')
    };
  }, [editingModel.provider, providerSnapshot, t]);

  const toggleModelSelection = (id: string) => {
    const selected = selectedModelIds.includes(id);
    const nextSelected = selected
      ? selectedModelIds.filter(item => item !== id)
      : [...selectedModelIds, id];
    setEditingModel({
      ...editingModel,
      availableModels: nextSelected.map(item => editingModel.availableModels?.find(model=>model.id===item)||({id:item,name:item})),
      model: nextSelected.includes(editingModel.model) ? editingModel.model : (nextSelected[0] || '')
    });
  };

  const addManualModelId = () => {
    const trimmed = manualModelId.trim();
    if (!trimmed) {
      return;
    }
    const nextSelected = selectedModelIds.includes(trimmed)
      ? selectedModelIds
      : [...selectedModelIds, trimmed];
    setEditingModel({
      ...editingModel,
      availableModels: nextSelected.map(item => editingModel.availableModels?.find(model=>model.id===item)||({id:item,name:item})),
      model: editingModel.model || trimmed
    });
    setManualModelId('');
  };

  const handleFetchModels = async () => {
    onClearNotice();
    const request = ++listRequest.current;
    const result = await onFetchModels(editingModel);
    if (request !== listRequest.current) return;
    setAvailableModels(result.success ? result.models : []);
    if (result.success) {
      onReportNotice(createSuccessNotice(t('config.fetchModelsSuccess', { count: String(result.models.length) }), 'fetch_models'));
      return;
    }
    onReportNotice(createErrorNotice(t('config.fetchModelsFailed', { error: result.error || t('common.error') }), 'fetch_models'));
  };

  return (
    <>
      <div className="config-header">
        <div className="config-page-title-block">
          <div className="config-page-title-row">
            <button type="button" onClick={onCancel} disabled={isSaving} className="btn-icon config-back-button" title={t('common.cancel')}>
              <IconArrowLeft size={24} />
            </button>
            <div className="config-page-icon">
              <IconCpu size={18} />
            </div>
            <div>
              <div className="config-title">{editingModel.id ? t('config.editModel') : t('config.newModel')}</div>
            </div>
          </div>
          <div className="config-subtitle config-page-subtitle">{t('settings.modelEditorDescription')}</div>
        </div>
      </div>

      <div className="config-content">
        <fieldset disabled={isSaving} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <div className="config-detail-shell">
        <div className="config-detail-section">
          <div className="form-section-title">{t('config.generalInfo')}</div>
          <div className="form-row">
          <div className="form-group form-group-span-2">
            <label>{t('config.configName')}</label>
            <input 
              className="form-control"
              value={editingModel.name} 
              onChange={e => {
                const normalizedName = e.target.value.replace(/[^a-zA-Z0-9_-]/g, '');
                setEditingModel({
                  ...editingModel,
                  name: normalizedName,
                  id: normalizedName
                });
              }}
              placeholder={t('config.placeholder.modelName')}
              autoFocus
              disabled={isEditingExisting}
            />
            <div className="form-help">{t('config.configNameHelp')}</div>
            <div className="form-help">仅支持英文、数字、下划线和短横线</div>
          </div>

          <div className="form-group">
            <label>{t('config.provider')}</label>
            <Select 
              disabled={isSaving}
              value={editingModel.provider || ''}
              onChange={handleProviderChange}
              options={providerOptions}
              placeholder={t('config.selectProvider')}
            />
            {editingModel.provider === 'custom' && (
              <div className="form-help">{t('config.providerCustomHelp')}</div>
            )}
          </div>
        </div>
        </div>

        <div className="config-detail-section">
          <div className="form-section-title">{t('config.connectionDetails')}</div>
          <div className="form-group">
          <label>{t('config.baseUrl')}</label>
          <input 
              className="form-control"
              value={editingModel.baseUrl || ''} 
              onChange={e => setEditingModel({...editingModel, baseUrl: e.target.value})}
              placeholder={editingModel.provider === 'custom' ? t('config.placeholder.customBaseUrl') : t('config.placeholder.baseUrl')}
            />
          <div className="form-help">
            {editingModel.provider === 'custom' ? t('config.baseUrlHelpCustom') : t('config.baseUrlHelp')}
          </div>
          {isLoadingProviderSnapshot && (
            <div className="form-help">{t('config.providerCapabilitiesLoading')}</div>
          )}
          {baseUrlProtocolNotice && (
            <div className={`config-inline-notice ${baseUrlProtocolNotice.tone === 'warning' ? 'warning' : 'info'}`}>
              {baseUrlProtocolNotice.message}
            </div>
          )}
        </div>

        <div className="form-group">
          <label>{t('config.apiKey')}</label>
          <input 
            className="form-control"
            type="password" 
            value={editingModel.apiKey} 
            onChange={e => setEditingModel({...editingModel, apiKey: e.target.value})}
            placeholder={editingModel.apiKeyStored ? '••••••••' : t('config.placeholder.apiKey')}
          />
          <div className="form-help">{t('config.apiKeyHelp')}</div>
        </div>
        </div>

        <div className="config-detail-section">
          <div className="form-section-title">{t('config.modelId')}</div>
          <div className="form-group">
          <label>{t('config.modelId')}</label>
          <div className="editor-inline-row">
            <div className="editor-inline-grow model-editor-select" ref={modelDropdownRef}>
              <button
                ref={modelTriggerRef}
                type="button"
                className="form-control model-editor-select-trigger"
                onClick={() => setIsModelDropdownOpen(prev => !prev)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (!isModelDropdownOpen) {
                      setIsModelDropdownOpen(true);
                      return;
                    }
                    if (selectableModels.length > 0) {
                      setActiveModelIndex(prev => (prev + 1 + selectableModels.length) % selectableModels.length);
                    }
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (!isModelDropdownOpen) {
                      setIsModelDropdownOpen(true);
                      return;
                    }
                    if (selectableModels.length > 0) {
                      setActiveModelIndex(prev => (prev - 1 + selectableModels.length) % selectableModels.length);
                    }
                    return;
                  }
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (!isModelDropdownOpen) {
                      setIsModelDropdownOpen(true);
                      return;
                    }
                    if (activeModelIndex >= 0 && selectableModels[activeModelIndex]) {
                      toggleModelSelection(selectableModels[activeModelIndex]);
                    }
                    return;
                  }
                  if (e.key === 'Escape' && isModelDropdownOpen) {
                    e.preventDefault();
                    setIsModelDropdownOpen(false);
                  }
                }}
              >
                <span className={`model-editor-select-value ${selectedModelIds.length > 0 ? 'has-value' : ''}`}>
                  {selectedModelIds.length > 0 ? selectedModelIds.join(', ') : t('config.selectModelIds')}
                </span>
                <IconChevronDown size={16} className="model-editor-select-chevron" />
              </button>
              {isModelDropdownOpen && (
                <div className={`model-editor-select-menu ${modelDropdownPlacement === 'top' ? 'is-top' : 'is-bottom'}`}>
                  <div className="model-editor-select-options">
                    {selectableModels.map(id => {
                      const itemIndex = selectableModels.indexOf(id);
                      const selected = selectedModelIds.includes(id);
                      const highlighted = itemIndex === activeModelIndex;
                      return (
                        <div
                          key={id}
                          onMouseEnter={() => setActiveModelIndex(itemIndex)}
                          onClick={() => {
                            toggleModelSelection(id);
                          }}
                          className={`model-editor-select-option ${selected ? 'is-selected' : ''} ${highlighted ? 'is-highlighted' : ''}`}
                        >
                          <div className="model-editor-select-option-check">
                            {selected && <IconCheck size={14} className="model-editor-select-option-check-icon" />}
                          </div>
                          <span>{id}</span>
                        </div>
                      );
                    })}
                    {selectableModels.length === 0 && (
                      <div className="model-editor-select-empty">暂无模型</div>
                    )}
                  </div>
                </div>
              )}
            </div>
            <button 
              onClick={handleFetchModels}
              className="btn btn-secondary"
              title={t('config.fetchModels')}
              disabled={!canFetchModels}
            >
              <IconRefresh size={18} /> {t('config.fetchModels')}
            </button>
          </div>
            <div className="editor-inline-row editor-inline-row-top">
              <input
                className="form-control editor-inline-grow"
                value={manualModelId}
                onChange={e => setManualModelId(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addManualModelId();
                  }
                }}
                placeholder={t('config.placeholder.manualModelId')}
              />
              <button
                type="button"
                onClick={addManualModelId}
                className="btn btn-secondary editor-inline-fixed"
              >
                {t('config.addModelId')}
              </button>
            </div>
          <div className="form-help">{t('config.modelIdHelp')}</div>
          <div className="form-help">{t('config.manualModelIdHelp')}</div>
          <details className="form-group" data-model-context-limits>
            <summary>{t('config.contextLimits')}</summary>
            <p className="form-help">{t('config.contextLimitsHelp')}</p>
            {selectedModelIds.map(id=><label key={id}>{id}<input className="form-control" type="number" min={4096} max={2000000} step={1} placeholder="65536" value={editingModel.availableModels?.find(item=>item.id===id)?.contextWindowTokens??''} onChange={event=>setEditingModel({...editingModel,availableModels:selectedModelIds.map(modelId=>({...editingModel.availableModels?.find(item=>item.id===modelId),id:modelId,name:modelId,...(modelId===id?{contextWindowTokens:event.target.value?Number(event.target.value):undefined}:{})}))})}/></label>)}
          </details>
          <details className="form-group"><summary>{t('product.modelCapabilities')}</summary><p className="form-help">{t('product.modelCapabilitiesHelp')}</p>
          {selectedModelIds.map(id=><div key={id}><strong>{id}</strong>{(['images','tools'] as const).map(kind=><label key={kind}>{t(`product.capability.${kind}`)}<select className="form-control" value={editingModel.availableModels?.find(item=>item.id===id)?.capabilities?.[kind]||'unknown'} onChange={event=>setEditingModel({...editingModel,availableModels:selectedModelIds.map(modelId=>{const existing=editingModel.availableModels?.find(item=>item.id===modelId);return {...existing,id:modelId,name:existing?.name||modelId,...(modelId===id?{capabilities:{images:'unknown',tools:'unknown',...existing?.capabilities,[kind]:event.target.value as 'unknown'|'supported'|'unsupported'}}:{})};})})}>{(['unknown','supported','unsupported'] as const).map(state=><option key={state} value={state}>{t(`product.capability.${state}`)}</option>)}</select></label>)}</div>)}
          </details>
          </div>

          {editingModel.provider === 'ollama' && (
            <OllamaManager
              editingModel={editingModel}
              onClearNotice={onClearNotice}
              onFetchModels={onFetchModels}
              onReportNotice={onReportNotice}
            />
          )}
        </div>

        </div>
        </fieldset>
      </div>

      <div className="config-detail-footer">
        <div className="form-actions config-detail-actions">
          <button type="button" className="btn btn-secondary" disabled={isSaving} onClick={onCancel}>{t('common.cancel')}</button>
          <button type="button" className="btn btn-primary" disabled={isSaving || editingModel.provider === 'anthropic'} onClick={onSave}>{t(isSaving ? 'common.saving' : 'common.save')}</button>
        </div>
      </div>
    </>
  );
});
