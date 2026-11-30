/** 凭据管理：列表（含公钥 / 指纹）+ 生成 SSH 密钥 / 新建 / 编辑。 */
import { useCallback, useEffect, useState } from 'react';
import { deleteCredential, listCredentials } from '../lib/api';
import { CredentialFormModal } from '../components/CredentialFormModal';
import type { CredentialCreateMode, CredentialModalMode } from '../components/CredentialFormModal';
import { useConfirm } from '../components/ConfirmDialog';
import { EmptyState, LoadError } from '../components/EmptyState';
import {
  IconCopy,
  IconKey,
  IconLock,
  IconPencil,
  IconPlus,
  IconTrash,
} from '../components/Icons';
import { Spinner, TableSkeleton } from '../components/Spinner';
import { CredentialTypeBadge } from '../components/StatusBadge';
import { useToast } from '../components/Toast';
import { useAppUi, useRefreshSignal } from '../hooks';
import type { CredentialDto } from '../../shared/types';
import {
  copyText,
  errorMessage,
  formatDateTime,
  formatRelativeTime,
  shortPublicKey,
} from '../utils';

interface ModalState {
  mode: CredentialModalMode;
  credential: CredentialDto | null;
  defaultCreateMode: CredentialCreateMode;
}

export function CredentialsPage() {
  const [credentials, setCredentials] = useState<CredentialDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const { setGlobalError } = useAppUi();
  const toast = useToast();
  const confirm = useConfirm();

  const load = useCallback(async () => {
    try {
      const response = await listCredentials();
      setCredentials(response.credentials);
      setLoadError(null);
      setGlobalError(null);
    } catch (error) {
      const message = errorMessage(error);
      setLoadError(message);
      setGlobalError(message);
    }
  }, [setGlobalError]);

  useEffect(() => {
    void load();
  }, [load]);

  useRefreshSignal(() => {
    void load();
  });

  const openCreate = (defaultCreateMode: CredentialCreateMode) => {
    setModal({ mode: 'create', credential: null, defaultCreateMode });
  };

  const openEdit = (credential: CredentialDto) => {
    setModal({ mode: 'edit', credential, defaultCreateMode: 'generate' });
  };

  const handleCopyPublicKey = async (credential: CredentialDto) => {
    if (!credential.publicKey) return;
    const ok = await copyText(credential.publicKey);
    if (ok) toast.success('公钥已复制');
    else toast.info('复制失败，请在编辑凭据中手动选中公钥复制');
  };

  const handleDelete = async (credential: CredentialDto) => {
    const confirmed = await confirm({
      title: '删除凭据',
      message: (
        <>
          确定删除凭据「<strong>{credential.name}</strong>」吗？引用它的同步项会自动解除引用，
          之后将无法访问对应的私有仓库。
        </>
      ),
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    setDeletingId(credential.id);
    try {
      const response = await deleteCredential(credential.id);
      toast.success(
        response.unlinkedItems > 0
          ? `已删除凭据，${response.unlinkedItems} 个同步项已解除引用`
          : '已删除凭据',
      );
      void load();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="page">
      <div className="callout">
        <IconLock size={16} />
        <div className="callout-body">
          <strong>凭据安全</strong>
          <span>
            私钥 / 令牌仅加密存储在服务端，界面不回显；SSH 凭据的公钥可复制到远端仓库
            （Deploy Keys / SSH Keys，需勾选写权限）。
          </span>
        </div>
      </div>

      <section className="card table-card">
        <header className="card-head">
          <div className="card-head-text">
            <h2 className="card-title">凭据列表</h2>
            <span className="card-count">{credentials ? credentials.length : '—'}</span>
          </div>
          <div className="card-head-actions">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => openCreate('paste')}
            >
              <IconPlus size={15} />
              添加已有凭据
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => openCreate('generate')}
            >
              <IconKey size={15} />
              生成 SSH 密钥
            </button>
          </div>
        </header>

        {credentials === null ? (
          loadError ? (
            <LoadError message={loadError} onRetry={() => void load()} />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>类型</th>
                    <th>公钥 / 指纹</th>
                    <th>用户名</th>
                    <th>更新时间</th>
                    <th className="cell-actions">
                      <span className="sr-only">操作</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <TableSkeleton rows={3} columns={6} />
                </tbody>
              </table>
            </div>
          )
        ) : credentials.length === 0 ? (
          <EmptyState
            icon={<IconKey size={24} />}
            title="暂无凭据"
            description="私有仓库需要凭据才能访问。推荐生成一对新的 SSH 密钥，或添加已有的私钥 / HTTPS 令牌。"
            action={
              <div className="empty-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => openCreate('generate')}
                >
                  <IconKey size={15} />
                  生成 SSH 密钥
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => openCreate('paste')}
                >
                  添加已有凭据
                </button>
              </div>
            }
          />
        ) : (
          <div className="table-wrap">
            <table className="table credentials-table">
              <thead>
                <tr>
                  <th>名称</th>
                  <th>类型</th>
                  <th>公钥 / 指纹</th>
                  <th>用户名</th>
                  <th>更新时间</th>
                  <th className="cell-actions">
                    <span className="sr-only">操作</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {credentials.map((credential) => (
                  <tr key={credential.id}>
                    <td>
                      <div className="credential-name">
                        <span className="credential-icon">
                          <IconKey size={15} />
                        </span>
                        <span>{credential.name}</span>
                      </div>
                    </td>
                    <td>
                      <CredentialTypeBadge type={credential.type} />
                    </td>
                    <td>
                      {credential.type === 'ssh_key' && credential.publicKey ? (
                        <div className="key-cell">
                          <div className="key-line">
                            <code className="key-preview" title={credential.publicKey}>
                              {shortPublicKey(credential.publicKey)}
                            </code>
                            <button
                              type="button"
                              className="icon-btn icon-btn-xs"
                              title="复制公钥"
                              aria-label="复制公钥"
                              onClick={() => void handleCopyPublicKey(credential)}
                            >
                              <IconCopy size={14} />
                            </button>
                          </div>
                          <span className="key-fingerprint" title={credential.fingerprint ?? ''}>
                            {credential.fingerprint ?? '指纹暂不可用'}
                          </span>
                        </div>
                      ) : credential.type === 'ssh_key' ? (
                        <span className="key-warning">
                          未推导出公钥
                          <button
                            type="button"
                            className="link-button"
                            onClick={() => openEdit(credential)}
                          >
                            重新上传私钥
                          </button>
                        </span>
                      ) : (
                        <span className="muted-text">—</span>
                      )}
                    </td>
                    <td>
                      {credential.username ? (
                        <code>{credential.username}</code>
                      ) : (
                        <span className="muted-text">—</span>
                      )}
                    </td>
                    <td className="cell-nowrap">
                      <span title={formatDateTime(credential.updatedAt)}>
                        {formatRelativeTime(credential.updatedAt)}
                      </span>
                    </td>
                    <td className="cell-actions">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="icon-btn"
                          title="编辑"
                          aria-label="编辑"
                          onClick={() => openEdit(credential)}
                        >
                          <IconPencil size={15} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-danger"
                          title="删除"
                          aria-label="删除"
                          disabled={deletingId === credential.id}
                          onClick={() => void handleDelete(credential)}
                        >
                          {deletingId === credential.id ? (
                            <Spinner size={14} />
                          ) : (
                            <IconTrash size={15} />
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {modal ? (
        <CredentialFormModal
          mode={modal.mode}
          credential={modal.credential}
          defaultCreateMode={modal.defaultCreateMode}
          onClose={() => setModal(null)}
          onSaved={() => {
            void load();
          }}
        />
      ) : null}
    </div>
  );
}
