/** 新增 / 编辑同步项（分组表单 + 连接测试）。 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ApiError,
  createItem,
  deleteItem,
  getItem,
  listCredentials,
  testConnection,
  updateItem,
} from '../lib/api';
import { useConfirm } from '../components/ConfirmDialog';
import { CredentialFormModal } from '../components/CredentialFormModal';
import { EmptyState } from '../components/EmptyState';
import { Field, FormSection } from '../components/Form';
import {
  IconActivity,
  IconAlert,
  IconCheckCircle,
  IconGitBranch,
  IconPlus,
  IconTrash,
} from '../components/Icons';
import { LoadingBlock, Spinner } from '../components/Spinner';
import { useToast } from '../components/Toast';
import { useAppUi, useRefreshSignal } from '../hooks';
import type {
  CredentialDto,
  ItemDto,
  ItemInput,
  TestConnectionResult,
} from '../../shared/types';
import {
  INTERVAL_PRESETS,
  INTERVAL_UNIT_LABELS,
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  cn,
  errorMessage,
  joinInterval,
  splitInterval,
  toNumberId,
  validateEmailList,
} from '../utils';
import type { IntervalUnit } from '../utils';

type BranchMode = 'all' | 'main' | 'custom';

interface FormState {
  name: string;
  sourceUrl: string;
  targetUrl: string;
  branchMode: BranchMode;
  branchCustom: string;
  syncTags: boolean;
  enabled: boolean;
  intervalAmount: string;
  intervalUnit: IntervalUnit;
  sourceCredentialId: string;
  targetCredentialId: string;
  alertEmails: string;
}

const EMPTY_FORM: FormState = {
  name: '',
  sourceUrl: '',
  targetUrl: '',
  branchMode: 'all',
  branchCustom: '',
  syncTags: true,
  enabled: true,
  intervalAmount: '5',
  intervalUnit: 'minutes',
  sourceCredentialId: '',
  targetCredentialId: '',
  alertEmails: '',
};

function branchModeFromSpec(spec: string): BranchMode {
  const value = spec.trim();
  if (!value || value === '*') return 'all';
  if (value === 'main') return 'main';
  return 'custom';
}

function branchCustomFromSpec(spec: string): string {
  const value = spec.trim();
  if (!value || value === '*' || value === 'main') return '';
  return value;
}

function formFromItem(item: ItemDto): FormState {
  const interval = splitInterval(item.intervalSeconds);
  return {
    name: item.name,
    sourceUrl: item.sourceUrl,
    targetUrl: item.targetUrl ?? '',
    branchMode: branchModeFromSpec(item.branches),
    branchCustom: branchCustomFromSpec(item.branches),
    syncTags: item.syncTags,
    enabled: item.enabled,
    intervalAmount: String(interval.amount),
    intervalUnit: interval.unit,
    sourceCredentialId: item.sourceCredentialId ? String(item.sourceCredentialId) : '',
    targetCredentialId: item.targetCredentialId ? String(item.targetCredentialId) : '',
    alertEmails: item.alertEmails ?? '',
  };
}

const BRANCH_PART_RE = /^[A-Za-z0-9._/*-]+$/;

function validateForm(form: FormState): Record<string, string> {
  const errors: Record<string, string> = {};
  const name = form.name.trim();
  if (!name) errors.name = '请输入同步项名称';
  else if (name.length > 100) errors.name = '名称不能超过 100 个字符';

  const sourceUrl = form.sourceUrl.trim();
  if (!sourceUrl) errors.sourceUrl = '请输入源仓库地址';
  else if (/\s/.test(sourceUrl) && !sourceUrl.startsWith('/')) {
    errors.sourceUrl = 'Git 地址不能包含空白字符';
  }

  const targetUrl = form.targetUrl.trim();
  if (targetUrl && /\s/.test(targetUrl) && !targetUrl.startsWith('/')) {
    errors.targetUrl = 'Git 地址不能包含空白字符';
  }

  if (form.branchMode === 'custom') {
    const branches = form.branchCustom.trim();
    if (!branches) {
      errors.branches = '请输入自定义分支规则，例如 main,dev,release/*';
    } else {
      const branchesValid = branches.split(',').every((part) => {
        const value = part.trim();
        return value.length > 0 && BRANCH_PART_RE.test(value) && !value.includes('..');
      });
      if (!branchesValid) {
        errors.branches = '分支格式不正确，使用逗号分隔的分支名，例如 main,dev,release/*';
      }
    }
  }

  const amount = Number(form.intervalAmount);
  if (!Number.isInteger(amount) || amount <= 0) {
    errors.interval = '请输入有效的间隔数值';
  } else {
    const seconds = joinInterval(amount, form.intervalUnit);
    if (seconds < MIN_INTERVAL_SECONDS) errors.interval = '间隔不能小于 10 秒';
    else if (seconds > MAX_INTERVAL_SECONDS) errors.interval = '间隔不能超过 30 天';
  }

  const emailError = validateEmailList(form.alertEmails);
  if (emailError) errors.alertEmails = emailError;

  return errors;
}

function TestResultPanel({
  label,
  ok,
  message,
  branches,
}: {
  label: string;
  ok: boolean;
  message: string;
  branches?: string[];
}) {
  return (
    <div className={cn('test-result', ok ? 'is-ok' : 'is-fail')}>
      <span className="test-result-icon">
        {ok ? <IconCheckCircle size={17} /> : <IconAlert size={17} />}
      </span>
      <div className="test-result-body">
        <span className="test-result-title">
          {label}：{message}
        </span>
        {branches && branches.length > 0 ? (
          <div className="test-branches">
            {branches.slice(0, 16).map((branch) => (
              <code key={branch} className="branch-chip">
                {branch}
              </code>
            ))}
            {branches.length > 16 ? (
              <span className="muted-text">等 {branches.length} 个分支</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ItemFormPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const confirm = useConfirm();
  const { setGlobalError } = useAppUi();

  const isEdit = Boolean(id);
  const itemId = useMemo(() => toNumberId(id), [id]);

  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [credentials, setCredentials] = useState<CredentialDto[]>([]);
  const [item, setItem] = useState<ItemDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [credentialModalTarget, setCredentialModalTarget] = useState<'source' | 'target' | null>(
    null,
  );

  const load = useCallback(async () => {
    try {
      const credentialsResponse = await listCredentials();
      setCredentials(credentialsResponse.credentials);
      if (isEdit) {
        if (!itemId) {
          setNotFound(true);
          return;
        }
        const itemResponse = await getItem(itemId);
        setItem(itemResponse.item);
        setForm(formFromItem(itemResponse.item));
      }
      setGlobalError(null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setNotFound(true);
      } else {
        setGlobalError(errorMessage(error));
      }
    } finally {
      setLoading(false);
    }
  }, [isEdit, itemId, setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const setBranchMode = (mode: BranchMode) => {
    setForm((previous) => ({ ...previous, branchMode: mode }));
    setErrors((previous) => {
      if (!previous.branches) return previous;
      const next = { ...previous };
      delete next.branches;
      return next;
    });
  };

  const handleCredentialSaved = (target: 'source' | 'target') => (credential: CredentialDto) => {
    setCredentials((previous) => {
      const exists = previous.some((entry) => entry.id === credential.id);
      const next = exists
        ? previous.map((entry) => (entry.id === credential.id ? credential : entry))
        : [...previous, credential];
      return next.sort((a, b) => a.id - b.id);
    });
    if (target === 'source') setField('sourceCredentialId', String(credential.id));
    else setField('targetCredentialId', String(credential.id));
    toast.success(`已选择凭据「${credential.name}」`);
  };

  const totalSeconds = useMemo(() => {
    const amount = Number(form.intervalAmount);
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    return joinInterval(amount, form.intervalUnit);
  }, [form.intervalAmount, form.intervalUnit]);

  const presetValue = useMemo(() => {
    const matched = INTERVAL_PRESETS.find((preset) => preset.seconds === totalSeconds);
    return matched ? String(matched.seconds) : '';
  }, [totalSeconds]);

  const handlePreset = (value: string) => {
    if (!value) return;
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const interval = splitInterval(seconds);
    setForm((previous) => ({
      ...previous,
      intervalAmount: String(interval.amount),
      intervalUnit: interval.unit,
    }));
    setErrors((previous) => {
      if (!previous.interval) return previous;
      const next = { ...previous };
      delete next.interval;
      return next;
    });
  };

  const handleTestConnection = async () => {
    if (testLoading) return;
    if (!form.sourceUrl.trim()) {
      setErrors((previous) => ({ ...previous, sourceUrl: '请先填写源仓库地址' }));
      return;
    }
    setTestLoading(true);
    setTestError(null);
    setTestResult(null);
    try {
      const result = await testConnection({
        sourceUrl: form.sourceUrl.trim(),
        sourceCredentialId: form.sourceCredentialId ? Number(form.sourceCredentialId) : null,
        targetUrl: form.targetUrl.trim() || null,
        targetCredentialId: form.targetCredentialId ? Number(form.targetCredentialId) : null,
      });
      setTestResult(result);
      if (result.source.ok) toast.success('源仓库连接成功');
      else toast.error('源仓库连接失败，请检查地址与凭据');
    } catch (error) {
      setTestError(errorMessage(error));
    } finally {
      setTestLoading(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const nextErrors = validateForm(form);
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      toast.error('请检查表单中的必填项与格式');
      return;
    }
    setSaving(true);
    const payload: ItemInput = {
      name: form.name.trim(),
      sourceUrl: form.sourceUrl.trim(),
      targetUrl: form.targetUrl.trim() || null,
      branches:
        form.branchMode === 'all'
          ? '*'
          : form.branchMode === 'main'
            ? 'main'
            : form.branchCustom.trim(),
      syncTags: form.syncTags,
      intervalSeconds: totalSeconds,
      enabled: form.enabled,
      sourceCredentialId: form.sourceCredentialId ? Number(form.sourceCredentialId) : null,
      targetCredentialId:
        form.targetUrl.trim() && form.targetCredentialId
          ? Number(form.targetCredentialId)
          : null,
      alertEmails: form.alertEmails.trim() || null,
    };
    try {
      if (isEdit && itemId) {
        await updateItem(itemId, payload);
        toast.success('同步项已保存');
        navigate(`/items/${itemId}`);
      } else {
        const response = await createItem(payload);
        toast.success('同步项已创建');
        navigate(`/items/${response.item.id}`);
      }
    } catch (error) {
      if (error instanceof ApiError && error.issues.length > 0) {
        const mapped: Record<string, string> = {};
        for (const issue of error.issues) {
          if (issue.path) mapped[issue.path] = issue.message;
        }
        setErrors(mapped);
      }
      toast.error(errorMessage(error));
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!itemId || deleting) return;
    const confirmed = await confirm({
      title: '删除同步项',
      message: (
        <>
          确定删除「<strong>{item?.name ?? form.name}</strong>」吗？该操作会同时删除历史运行记录与
          本地仓库数据，且不可恢复。
        </>
      ),
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    setDeleting(true);
    try {
      await deleteItem(itemId);
      toast.success('已删除同步项');
      navigate('/', { replace: true });
    } catch (error) {
      toast.error(errorMessage(error));
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="page">
        <div className="card">
          <LoadingBlock text="正在加载同步项配置…" />
        </div>
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="page">
        <div className="card">
          <EmptyState
            icon={<IconGitBranch size={24} />}
            title="同步项不存在"
            description="该同步项可能已被删除，请返回仪表盘查看全部同步项。"
            action={
              <Link to="/" className="btn btn-primary">
                返回仪表盘
              </Link>
            }
          />
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <nav className="breadcrumbs" aria-label="面包屑">
        <Link to="/">仪表盘</Link>
        <span className="breadcrumb-sep">/</span>
        {isEdit ? (
          <>
            <Link to={`/items/${itemId ?? ''}`}>{item?.name ?? '同步项'}</Link>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-current">编辑</span>
          </>
        ) : (
          <span className="breadcrumb-current">新增同步项</span>
        )}
      </nav>

      <form className="form-page" onSubmit={handleSubmit} noValidate>
        <FormSection
          title="基本信息"
          description="同步项的展示名称与启用状态"
        >
          <div className="form-grid">
            <Field
              label="名称"
              required
              htmlFor="item-name"
              error={errors.name}
              hint="用于在列表与告警邮件中标识这个同步项，建议简短且唯一"
            >
              <input
                id="item-name"
                className="input"
                type="text"
                maxLength={100}
                placeholder="例如：blog-sync"
                value={form.name}
                onChange={(event) => setField('name', event.target.value)}
              />
            </Field>
            <div className="field">
              <span className="field-label">启用状态</span>
              <div className="switch-field switch-field-spaced">
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.enabled}
                  aria-label="启用该同步项"
                  className={cn('switch', form.enabled && 'is-on')}
                  onClick={() => setField('enabled', !form.enabled)}
                >
                  <span className="switch-knob" />
                </button>
                <span className="switch-text">
                  <span className="switch-label">启用该同步项</span>
                  <span className="switch-hint">停用后调度器将不再自动运行</span>
                </span>
              </div>
            </div>
          </div>
        </FormSection>

        <FormSection
          title="仓库"
          description="源仓库到目标仓库的同步；目标留空则只做本地镜像备份"
          actions={
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => void handleTestConnection()}
              disabled={testLoading}
            >
              {testLoading ? (
                <>
                  <Spinner size={14} />
                  测试中…
                </>
              ) : (
                <>
                  <IconActivity size={15} />
                  测试连接
                </>
              )}
            </button>
          }
        >
          <div className="form-grid">
            <Field
              label="源仓库地址"
              required
              className="span-2"
              htmlFor="item-source-url"
              error={errors.sourceUrl}
              hint="支持 SSH（git@github.com:me/blog.git）或 HTTPS（https://github.com/me/blog.git）"
            >
              <input
                id="item-source-url"
                className="input input-mono"
                type="text"
                placeholder="git@github.com:me/blog.git"
                value={form.sourceUrl}
                onChange={(event) => setField('sourceUrl', event.target.value)}
              />
            </Field>
            <Field
              label="目标仓库地址"
              className="span-2"
              htmlFor="item-target-url"
              error={errors.targetUrl}
              hint="留空表示仅本地镜像备份：源仓库会镜像到服务器的数据目录，不推送到远程仓库"
            >
              <input
                id="item-target-url"
                className="input input-mono"
                type="text"
                placeholder="git@gitlab.example.com:mirror/blog.git（可选）"
                value={form.targetUrl}
                onChange={(event) => {
                  const value = event.target.value;
                  setForm((previous) => ({
                    ...previous,
                    targetUrl: value,
                    targetCredentialId: value.trim() ? previous.targetCredentialId : '',
                  }));
                  setErrors((previous) => {
                    if (!previous.targetUrl) return previous;
                    const next = { ...previous };
                    delete next.targetUrl;
                    return next;
                  });
                }}
              />
            </Field>
            <Field
              label="同步分支"
              htmlFor="item-branches"
              error={errors.branches}
              hint="默认同步所有分支（包括以后新建的分支）；如需限制可改为仅主分支或自定义规则"
            >
              <div className="branch-mode">
                <div className="segmented segmented-block" role="group" aria-label="分支模式">
                  <button
                    type="button"
                    className={cn('segmented-btn', form.branchMode === 'all' && 'is-active')}
                    onClick={() => setBranchMode('all')}
                    aria-pressed={form.branchMode === 'all'}
                  >
                    全部分支（*）
                  </button>
                  <button
                    type="button"
                    className={cn('segmented-btn', form.branchMode === 'main' && 'is-active')}
                    onClick={() => setBranchMode('main')}
                    aria-pressed={form.branchMode === 'main'}
                  >
                    仅主分支
                  </button>
                  <button
                    type="button"
                    className={cn('segmented-btn', form.branchMode === 'custom' && 'is-active')}
                    onClick={() => setBranchMode('custom')}
                    aria-pressed={form.branchMode === 'custom'}
                  >
                    自定义
                  </button>
                </div>
                {form.branchMode === 'custom' ? (
                  <input
                    id="item-branches"
                    className="input input-mono branch-custom-input"
                    type="text"
                    placeholder="main,dev,release/*"
                    value={form.branchCustom}
                    onChange={(event) => {
                      setForm((previous) => ({ ...previous, branchCustom: event.target.value }));
                      setErrors((previous) => {
                        if (!previous.branches) return previous;
                        const next = { ...previous };
                        delete next.branches;
                        return next;
                      });
                    }}
                  />
                ) : null}
              </div>
            </Field>
            <div className="field">
              <span className="field-label">标签同步</span>
              <div className="switch-field">
                <button
                  type="button"
                  role="switch"
                  aria-checked={form.syncTags}
                  aria-label="同步标签"
                  className={cn('switch', form.syncTags && 'is-on')}
                  onClick={() => setField('syncTags', !form.syncTags)}
                >
                  <span className="switch-knob" />
                </button>
                <span className="switch-text">
                  <span className="switch-label">同步 tag 引用</span>
                  <span className="switch-hint">仅同步模式（配置了目标仓库）时生效</span>
                </span>
              </div>
            </div>
          </div>

          {testResult ? (
            <div className="test-results">
              <TestResultPanel
                label="源仓库"
                ok={testResult.source.ok}
                message={testResult.source.message}
                branches={testResult.source.branches}
              />
              {testResult.target ? (
                <TestResultPanel
                  label="目标仓库"
                  ok={testResult.target.ok}
                  message={testResult.target.message}
                />
              ) : null}
            </div>
          ) : null}
          {testError ? (
            <p className="form-error" role="alert">
              {testError}
            </p>
          ) : null}
        </FormSection>

        <FormSection title="调度" description="按固定间隔自动运行，最小 10 秒、最大 30 天">
          <div className="form-grid">
            <Field
              label="运行间隔"
              required
              htmlFor="item-interval"
              error={errors.interval}
              hint={
                totalSeconds > 0
                  ? `当前间隔为 ${totalSeconds} 秒`
                  : '输入大于 0 的整数并选择单位'
              }
            >
              <div className="interval-row">
                <input
                  id="item-interval"
                  className="input interval-amount"
                  type="number"
                  min={1}
                  step={1}
                  value={form.intervalAmount}
                  onChange={(event) => setField('intervalAmount', event.target.value)}
                />
                <select
                  className="select interval-unit"
                  aria-label="间隔单位"
                  value={form.intervalUnit}
                  onChange={(event) =>
                    setField('intervalUnit', event.target.value as IntervalUnit)
                  }
                >
                  {(['seconds', 'minutes', 'hours'] as const).map((unit) => (
                    <option key={unit} value={unit}>
                      {INTERVAL_UNIT_LABELS[unit]}
                    </option>
                  ))}
                </select>
              </div>
            </Field>
            <Field label="常用预设" htmlFor="item-preset" hint="选择预设可快速填充运行间隔">
              <select
                id="item-preset"
                className="select"
                value={presetValue}
                onChange={(event) => handlePreset(event.target.value)}
              >
                <option value="">自定义</option>
                {INTERVAL_PRESETS.map((preset) => (
                  <option key={preset.seconds} value={preset.seconds}>
                    {preset.label}（{preset.seconds} 秒）
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </FormSection>

        <FormSection
          title="凭据"
          description="私有仓库需要凭据，可直接新建（推荐生成 SSH 密钥）；公开仓库可留空使用匿名访问"
          actions={
            <Link to="/credentials" className="link-sm">
              管理凭据
            </Link>
          }
        >
          <div className="form-grid">
            <Field
              label="源凭据"
              htmlFor="item-source-credential"
              hint="拉取私有仓库时使用；公开仓库可留空"
            >
              <div className="select-with-action">
                <select
                  id="item-source-credential"
                  className="select"
                  value={form.sourceCredentialId}
                  onChange={(event) => setField('sourceCredentialId', event.target.value)}
                >
                  <option value="">无（公开仓库 / 匿名）</option>
                  {credentials.map((credential) => (
                    <option key={credential.id} value={credential.id}>
                      {`${credential.name}（${credential.type === 'ssh_key' ? 'SSH 密钥' : 'HTTPS 令牌'}）`}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setCredentialModalTarget('source')}
                >
                  <IconPlus size={14} />
                  新建
                </button>
              </div>
            </Field>
            <Field
              label="目标凭据"
              htmlFor="item-target-credential"
              hint={
                form.targetUrl.trim()
                  ? '推送到目标私有仓库时使用；公开仓库可留空'
                  : '仅本地备份模式（目标地址为空）无需目标凭据'
              }
            >
              <div className="select-with-action">
                <select
                  id="item-target-credential"
                  className="select"
                  value={form.targetUrl.trim() ? form.targetCredentialId : ''}
                  disabled={!form.targetUrl.trim()}
                  onChange={(event) => setField('targetCredentialId', event.target.value)}
                >
                  <option value="">无（公开仓库 / 匿名）</option>
                  {credentials.map((credential) => (
                    <option key={credential.id} value={credential.id}>
                      {`${credential.name}（${credential.type === 'ssh_key' ? 'SSH 密钥' : 'HTTPS 令牌'}）`}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={!form.targetUrl.trim()}
                  title={
                    form.targetUrl.trim() ? '新建目标凭据' : '仅本地备份模式无需目标凭据'
                  }
                  onClick={() => setCredentialModalTarget('target')}
                >
                  <IconPlus size={14} />
                  新建
                </button>
              </div>
            </Field>
          </div>
        </FormSection>

        <FormSection title="告警" description="同步失败、推送失败或发生冲突时发送邮件提醒">
          <div className="form-grid">
            <Field
              label="告警邮箱"
              className="span-2"
              htmlFor="item-alert-emails"
              error={errors.alertEmails}
              hint="多个邮箱用逗号分隔；留空则使用设置中的全局默认告警邮箱"
            >
              <input
                id="item-alert-emails"
                className="input"
                type="text"
                placeholder="ops@example.com, dev@example.com"
                value={form.alertEmails}
                onChange={(event) => setField('alertEmails', event.target.value)}
              />
            </Field>
          </div>
        </FormSection>

        <div className="form-actions">
          {isEdit ? (
            <button
              type="button"
              className="btn btn-danger-ghost"
              onClick={() => void handleDelete()}
              disabled={deleting || saving}
            >
              <IconTrash size={15} />
              {deleting ? '删除中…' : '删除同步项'}
            </button>
          ) : (
            <span />
          )}
          <div className="form-actions-right">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => navigate(isEdit && itemId ? `/items/${itemId}` : '/')}
              disabled={saving}
            >
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? (
                <>
                  <Spinner size={15} />
                  保存中…
                </>
              ) : (
                '保存同步项'
              )}
            </button>
          </div>
        </div>
      </form>

      {credentialModalTarget ? (
        <CredentialFormModal
          mode="create"
          credential={null}
          defaultCreateMode="generate"
          onClose={() => setCredentialModalTarget(null)}
          onSaved={handleCredentialSaved(credentialModalTarget)}
        />
      ) : null}
    </div>
  );
}
