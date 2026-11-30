/**
 * 凭据表单弹窗（新建 / 编辑复用）。
 *
 * 新建支持三种方式：
 *  - generate：在服务端生成 SSH 密钥对（推荐），成功后展示公钥 / 指纹供复制到远端；
 *  - paste：粘贴已有 SSH 私钥，服务端尝试推导公钥；publicKeyWarning 用 toast 警告；
 *  - https：用户名 + 密码 / Token（可切换明文显示）。
 * 编辑：名称、类型、用户名；secret 留空表示不修改，SSH 凭据展示已保存的公钥与指纹。
 */
import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  CredentialDto,
  CredentialInput,
  CredentialType,
  CredentialUpdate,
  SshKeyGenerateInput,
} from '../../shared/types';
import {
  ApiError,
  createCredential,
  generateSshKey,
  updateCredential,
} from '../lib/api';
import { cn, copyText, errorMessage } from '../utils';
import { Field } from './Form';
import {
  IconAlert,
  IconCheckCircle,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconKey,
  IconLock,
} from './Icons';
import { Modal } from './Modal';
import { Spinner } from './Spinner';
import { useToast } from './Toast';

export type CredentialCreateMode = 'generate' | 'paste' | 'https';
export type CredentialModalMode = 'create' | 'edit';

const RSA_BITS_OPTIONS = [2048, 3072, 4096] as const;

interface CreatedResult {
  credential: CredentialDto;
  publicKey: string | null;
  fingerprint: string | null;
  kind: 'generated' | 'derived';
}

export interface CredentialFormModalProps {
  mode?: CredentialModalMode;
  /** 编辑模式必须传入；新建模式为 null。 */
  credential?: CredentialDto | null;
  defaultCreateMode?: CredentialCreateMode;
  onClose: () => void;
  onSaved: (credential: CredentialDto) => void;
}

const MODE_META: Record<CredentialCreateMode, { label: string; description: string }> = {
  generate: {
    label: '生成 SSH 密钥',
    description: '在服务端生成密钥对，私钥加密保存；公钥可复制到远端仓库（推荐）',
  },
  paste: {
    label: '粘贴已有私钥',
    description: '已有 SSH 私钥时使用；服务端会尝试推导公钥以便核对',
  },
  https: {
    label: 'HTTPS 令牌',
    description: '使用用户名 + 密码 / Access Token 访问 HTTPS 仓库',
  },
};

export function CredentialFormModal({
  mode = 'create',
  credential = null,
  defaultCreateMode = 'generate',
  onClose,
  onSaved,
}: CredentialFormModalProps) {
  const isEdit = mode === 'edit' && credential !== null;
  const toast = useToast();
  const keyRef = useRef<HTMLPreElement | null>(null);

  const [createMode, setCreateMode] = useState<CredentialCreateMode>(defaultCreateMode);
  const [editType, setEditType] = useState<CredentialType>(credential?.type ?? 'ssh_key');
  const [name, setName] = useState(credential?.name ?? '');
  const [keyType, setKeyType] = useState<'ed25519' | 'rsa'>('ed25519');
  const [rsaBits, setRsaBits] = useState<string>('4096');
  const [passphrase, setPassphrase] = useState('');
  const [comment, setComment] = useState('git-sync');
  const [privateKey, setPrivateKey] = useState('');
  const [username, setUsername] = useState(credential?.username ?? '');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<CreatedResult | null>(null);

  const title = result
    ? result.kind === 'generated'
      ? 'SSH 密钥已生成'
      : 'SSH 凭据已创建'
    : isEdit
      ? '编辑凭据'
      : '新建凭据';

  const description = result
    ? undefined
    : isEdit
      ? '凭据内容不会明文回显；私钥 / 令牌留空表示保持不变'
      : '根据远端仓库协议选择凭据类型';

  const clearError = (key: string) => {
    setErrors((previous) => {
      if (!previous[key]) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  };

  const switchCreateMode = (next: CredentialCreateMode) => {
    setCreateMode(next);
    setErrors({});
  };

  const validate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    if (!name.trim()) next.name = '请输入凭据名称';
    else if (name.trim().length > 100) next.name = '名称不能超过 100 个字符';
    if (passphrase.length > 500) next.passphrase = '口令不能超过 500 个字符';

    if (isEdit && credential) {
      const switched = editType !== credential.type;
      if (switched) {
        if (editType === 'ssh_key' && privateKey.trim().length === 0) {
          next.secret = '切换为 SSH 密钥后请粘贴新的私钥';
        }
        if (editType === 'https_token' && secret.length === 0) {
          next.secret = '切换为 HTTPS 令牌后请填写密码 / Token';
        }
      }
      if (editType === 'https_token' && !username.trim()) {
        next.username = '请输入用户名';
      }
      return next;
    }

    if (createMode === 'generate') {
      if (keyType === 'rsa') {
        const bits = Number(rsaBits);
        if (!RSA_BITS_OPTIONS.includes(bits as (typeof RSA_BITS_OPTIONS)[number])) {
          next.rsaBits = '请选择有效的 RSA 位数';
        }
      }
      if (comment.trim().length > 200) next.comment = '备注不能超过 200 个字符';
      return next;
    }

    if (createMode === 'paste') {
      if (!privateKey.trim()) next.privateKey = '请粘贴 SSH 私钥内容';
      return next;
    }

    // https
    if (!username.trim()) next.username = '请输入用户名';
    if (!secret) next.secret = '请输入密码 / Token';
    return next;
  };

  const mapApiErrors = (error: unknown) => {
    if (error instanceof ApiError && error.issues.length > 0) {
      const mapped: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path) mapped[issue.path] = issue.message;
      }
      setErrors(mapped);
    }
  };

  const selectKeyText = () => {
    const element = keyRef.current;
    if (!element) return;
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  };

  const handleCopy = async (text: string) => {
    if (!text) return;
    const ok = await copyText(text);
    if (ok) {
      toast.success('公钥已复制');
    } else {
      selectKeyText();
      toast.info('复制失败，公钥已选中，请按 Ctrl+C 手动复制');
    }
  };

  const finishResult = () => {
    const current = result;
    if (!current) return;
    onSaved(current.credential);
    onClose();
  };

  const handleClose = () => {
    if (submitting) return;
    if (result) finishResult();
    else onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const nextErrors = validate();
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;
    setSubmitting(true);
    try {
      if (isEdit && credential) {
        const payload: CredentialUpdate = {
          name: name.trim(),
          type: editType,
          username: editType === 'https_token' ? username.trim() : null,
        };
        if (editType === 'ssh_key' && privateKey.length > 0) payload.secret = privateKey;
        if (editType === 'https_token' && secret.length > 0) payload.secret = secret;
        if (editType === 'ssh_key' && passphrase.length > 0) payload.passphrase = passphrase;
        const response = await updateCredential(credential.id, payload);
        if (response.publicKeyWarning) toast.warning(response.publicKeyWarning);
        else toast.success('凭据已保存');
        onSaved(response.credential);
        onClose();
        return;
      }

      if (createMode === 'generate') {
        const payload: SshKeyGenerateInput = {
          name: name.trim(),
          keyType,
        };
        if (keyType === 'rsa') payload.bits = Number(rsaBits);
        if (passphrase.length > 0) payload.passphrase = passphrase;
        if (comment.trim()) payload.comment = comment.trim();
        const response = await generateSshKey(payload);
        setResult({
          credential: response.credential,
          publicKey: response.publicKey,
          fingerprint: response.fingerprint,
          kind: 'generated',
        });
        toast.success('SSH 密钥已生成，请把公钥添加到远端仓库');
        return;
      }

      if (createMode === 'paste') {
        const payload: CredentialInput = {
          name: name.trim(),
          type: 'ssh_key',
          username: null,
          secret: privateKey,
          passphrase: passphrase.length > 0 ? passphrase : null,
        };
        const response = await createCredential(payload);
        if (response.publicKeyWarning) toast.warning(response.publicKeyWarning);
        if (response.credential.publicKey) {
          setResult({
            credential: response.credential,
            publicKey: response.credential.publicKey,
            fingerprint: response.credential.fingerprint,
            kind: 'derived',
          });
          toast.success('SSH 凭据已创建');
        } else {
          toast.success('凭据已创建');
          onSaved(response.credential);
          onClose();
        }
        return;
      }

      const payload: CredentialInput = {
        name: name.trim(),
        type: 'https_token',
        username: username.trim(),
        secret,
        passphrase: null,
      };
      const response = await createCredential(payload);
      if (response.publicKeyWarning) toast.warning(response.publicKeyWarning);
      toast.success('凭据已创建');
      onSaved(response.credential);
      onClose();
    } catch (error) {
      mapApiErrors(error);
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  const resultView = result ? (
    <div className="generated-result">
      <div className="generated-head">
        <span className="generated-icon">
          <IconCheckCircle size={19} />
        </span>
        <div>
          <p className="generated-desc">
            凭据「<strong>{result.credential.name}</strong>」已保存。
            {result.kind === 'generated'
              ? '请将下面的公钥添加到远端仓库，再回到同步项中选用该凭据。'
              : '已从私钥推导出公钥，请确认与远端仓库中配置的一致。'}
          </p>
        </div>
      </div>

      {result.publicKey ? (
        <>
          <div className="generated-label-row">
            <span className="field-label">公钥（OpenSSH）</span>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => void handleCopy(result.publicKey ?? '')}
            >
              <IconCopy size={13} />
              复制公钥
            </button>
          </div>
          <pre className="generated-key" ref={keyRef}>
            {result.publicKey}
          </pre>
          {result.fingerprint ? (
            <div className="generated-meta">
              <span className="field-label">指纹</span>
              <code className="fingerprint">{result.fingerprint}</code>
            </div>
          ) : null}
        </>
      ) : null}

      <div className="callout">
        <IconLock size={15} />
        <div className="callout-body">
          <strong>如何添加公钥</strong>
          <span>
            请把公钥添加到 GitHub / GitLab / Gitee 仓库的 Deploy Keys / SSH Keys，
            并勾选写权限（Allow write access / 写权限）。
          </span>
        </div>
      </div>
      <p className="muted-text">私钥只加密保存在服务端，不会显示在界面上。</p>
    </div>
  ) : null;

  const footer = result ? (
    <button type="button" className="btn btn-primary" onClick={finishResult}>
      完成
    </button>
  ) : (
    <>
      <button type="button" className="btn btn-secondary" onClick={handleClose} disabled={submitting}>
        取消
      </button>
      <button type="submit" form="credential-form" className="btn btn-primary" disabled={submitting}>
        {submitting ? (
          <>
            <Spinner size={14} />
            {isEdit ? '保存中…' : createMode === 'generate' ? '生成中…' : '创建中…'}
          </>
        ) : isEdit ? (
          '保存凭据'
        ) : createMode === 'generate' ? (
          '生成密钥'
        ) : (
          '创建凭据'
        )}
      </button>
    </>
  );

  return (
    <Modal
      open
      title={title}
      description={description}
      onClose={handleClose}
      width={620}
      footer={footer}
    >
      {resultView ?? (
        <form id="credential-form" className="form-stack" onSubmit={handleSubmit} noValidate>
          {!isEdit ? (
            <div className="field">
              <span className="field-label">凭据类型</span>
              <div className="segmented segmented-block" role="group" aria-label="凭据类型">
                {(Object.keys(MODE_META) as CredentialCreateMode[]).map((option) => (
                  <button
                    key={option}
                    type="button"
                    className={cn('segmented-btn', createMode === option && 'is-active')}
                    onClick={() => switchCreateMode(option)}
                    aria-pressed={createMode === option}
                  >
                    {MODE_META[option].label}
                    {option === 'generate' ? <span className="segmented-tag">推荐</span> : null}
                  </button>
                ))}
              </div>
              <p className="field-hint">{MODE_META[createMode].description}</p>
            </div>
          ) : null}

          {isEdit ? (
            <div className="field">
              <span className="field-label">类型</span>
              <div className="segmented" role="group" aria-label="凭据类型">
                <button
                  type="button"
                  className={cn('segmented-btn', editType === 'ssh_key' && 'is-active')}
                  onClick={() => {
                    setEditType('ssh_key');
                    setErrors({});
                  }}
                  aria-pressed={editType === 'ssh_key'}
                >
                  SSH 密钥
                </button>
                <button
                  type="button"
                  className={cn('segmented-btn', editType === 'https_token' && 'is-active')}
                  onClick={() => {
                    setEditType('https_token');
                    setErrors({});
                  }}
                  aria-pressed={editType === 'https_token'}
                >
                  HTTPS 令牌
                </button>
              </div>
            </div>
          ) : null}

          <Field label="名称" required htmlFor="credential-name" error={errors.name}>
            <input
              id="credential-name"
              className="input"
              type="text"
              maxLength={100}
              placeholder="例如：github-deploy-key"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                clearError('name');
              }}
              autoComplete="off"
              autoFocus
            />
          </Field>

          {/* ---------- 新建：生成 SSH 密钥 ---------- */}
          {!isEdit && createMode === 'generate' ? (
            <>
              <div className="form-grid">
                <div className="field">
                  <span className="field-label">密钥类型</span>
                  <div className="segmented" role="group" aria-label="密钥类型">
                    <button
                      type="button"
                      className={cn('segmented-btn', keyType === 'ed25519' && 'is-active')}
                      onClick={() => setKeyType('ed25519')}
                      aria-pressed={keyType === 'ed25519'}
                    >
                      ed25519（推荐）
                    </button>
                    <button
                      type="button"
                      className={cn('segmented-btn', keyType === 'rsa' && 'is-active')}
                      onClick={() => setKeyType('rsa')}
                      aria-pressed={keyType === 'rsa'}
                    >
                      RSA
                    </button>
                  </div>
                  <p className="field-hint">
                    {keyType === 'ed25519'
                      ? '更安全、更短，兼容现代 Git 服务'
                      : '部分老旧 Git 服务只支持 RSA，密钥更长'}
                  </p>
                </div>
                {keyType === 'rsa' ? (
                  <Field
                    label="RSA 位数"
                    htmlFor="credential-rsa-bits"
                    error={errors.rsaBits}
                    hint="4096 位更安全；2048 位兼容性更好"
                  >
                    <select
                      id="credential-rsa-bits"
                      className="select"
                      value={rsaBits}
                      onChange={(event) => setRsaBits(event.target.value)}
                    >
                      {RSA_BITS_OPTIONS.map((bits) => (
                        <option key={bits} value={bits}>
                          {bits} 位
                        </option>
                      ))}
                    </select>
                  </Field>
                ) : null}
              </div>

              <div className="form-grid">
                <Field
                  label="私钥口令（可选）"
                  htmlFor="credential-passphrase"
                  error={errors.passphrase}
                  hint="留空则私钥无口令；设置后服务端会加密保存"
                >
                  <input
                    id="credential-passphrase"
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    placeholder="留空表示无口令"
                    value={passphrase}
                    onChange={(event) => {
                      setPassphrase(event.target.value);
                      clearError('passphrase');
                    }}
                  />
                </Field>
                <Field
                  label="备注（可选）"
                  htmlFor="credential-comment"
                  error={errors.comment}
                  hint="追加到公钥末尾，便于在远端识别，例如 git-sync@server"
                >
                  <input
                    id="credential-comment"
                    className="input input-mono"
                    type="text"
                    maxLength={200}
                    value={comment}
                    onChange={(event) => {
                      setComment(event.target.value);
                      clearError('comment');
                    }}
                  />
                </Field>
              </div>

              <div className="callout">
                <IconKey size={15} />
                <div className="callout-body">
                  <strong>生成后会展示公钥</strong>
                  <span>
                    私钥加密保存在服务端；请把公钥添加到远端仓库的 Deploy Keys / SSH Keys，
                    并勾选写权限。
                  </span>
                </div>
              </div>
            </>
          ) : null}

          {/* ---------- 新建：粘贴已有私钥 / 编辑：SSH ---------- */}
          {(isEdit ? editType === 'ssh_key' : createMode === 'paste') ? (
            <>
              {isEdit && credential.publicKey ? (
                <div className="key-display">
                  <div className="generated-label-row">
                    <span className="field-label">已保存的公钥</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-xs"
                      onClick={() => void handleCopy(credential.publicKey ?? '')}
                    >
                      <IconCopy size={13} />
                      复制
                    </button>
                  </div>
                  <pre className="generated-key">{credential.publicKey}</pre>
                  <div className="generated-meta">
                    <span className="field-label">指纹</span>
                    <code className="fingerprint">{credential.fingerprint ?? '暂不可用'}</code>
                  </div>
                </div>
              ) : null}
              {isEdit && !credential.publicKey ? (
                <div className="callout callout-compact">
                  <IconAlert size={15} />
                  <span>该凭据当前没有可用的公钥（私钥可能无法解析），可重新上传私钥后重试。</span>
                </div>
              ) : null}

              <Field
                label={isEdit ? '上传新私钥（可选，留空保持不变）' : 'SSH 私钥'}
                required={!isEdit}
                htmlFor="credential-private-key"
                error={errors.privateKey ?? errors.secret}
                hint={
                  isEdit
                    ? '界面不会回显已保存的私钥；留空表示继续使用原私钥'
                    : '粘贴完整的 OpenSSH 私钥内容，以 -----BEGIN ... PRIVATE KEY----- 开头'
                }
              >
                <textarea
                  id="credential-private-key"
                  className="input textarea input-mono"
                  rows={6}
                  placeholder={
                    isEdit
                      ? '留空保持原私钥不变'
                      : '-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----'
                  }
                  value={privateKey}
                  onChange={(event) => {
                    setPrivateKey(event.target.value);
                    clearError('privateKey');
                    clearError('secret');
                  }}
                  spellCheck={false}
                  autoComplete="off"
                />
              </Field>

              <Field
                label={isEdit ? '私钥口令（可选，留空保持不变）' : '私钥口令（可选）'}
                htmlFor="credential-passphrase"
                error={errors.passphrase}
                hint="仅当私钥设置了口令时填写"
              >
                <input
                  id="credential-passphrase"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  placeholder="私钥口令"
                  value={passphrase}
                  onChange={(event) => {
                    setPassphrase(event.target.value);
                    clearError('passphrase');
                  }}
                />
              </Field>
            </>
          ) : null}

          {/* ---------- HTTPS：新建 / 编辑 ---------- */}
          {(isEdit ? editType === 'https_token' : createMode === 'https') ? (
            <>
              <Field
                label="用户名"
                required
                htmlFor="credential-username"
                error={errors.username}
                hint="例如 oauth2、x-access-token 或你的 GitHub 用户名"
              >
                <input
                  id="credential-username"
                  className="input input-mono"
                  type="text"
                  autoComplete="off"
                  placeholder="oauth2"
                  value={username}
                  onChange={(event) => {
                    setUsername(event.target.value);
                    clearError('username');
                  }}
                />
              </Field>

              <Field
                label={isEdit ? '密码 / Token（留空保持不变）' : '密码 / Token'}
                required={!isEdit}
                htmlFor="credential-secret"
                error={errors.secret}
                hint={
                  isEdit
                    ? '界面不会回显已保存的令牌；留空表示继续使用原令牌'
                    : '例如 GitHub Personal Access Token，仅加密存储在服务端'
                }
              >
                <div className="input-with-action">
                  <input
                    id="credential-secret"
                    className="input"
                    type={showSecret ? 'text' : 'password'}
                    autoComplete="new-password"
                    placeholder={isEdit ? '留空保持原令牌不变' : 'ghp_xxxxxxxxxxxx'}
                    value={secret}
                    onChange={(event) => {
                      setSecret(event.target.value);
                      clearError('secret');
                    }}
                  />
                  <button
                    type="button"
                    className="input-action-btn"
                    onClick={() => setShowSecret((value) => !value)}
                    aria-label={showSecret ? '隐藏密码' : '显示密码'}
                    title={showSecret ? '隐藏密码' : '显示密码'}
                  >
                    {showSecret ? <IconEyeOff size={15} /> : <IconEye size={15} />}
                  </button>
                </div>
              </Field>

              <div className="callout callout-compact">
                <IconLock size={15} />
                <span>密码 / Token 仅加密存储在服务端，界面不回显。</span>
              </div>
            </>
          ) : null}
        </form>
      )}
    </Modal>
  );
}
