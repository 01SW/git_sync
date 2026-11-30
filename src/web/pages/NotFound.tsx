/** 404 页。 */
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState';
import { IconDashboard } from '../components/Icons';

export function NotFoundPage() {
  return (
    <div className="page">
      <div className="card">
        <EmptyState
          icon={<IconDashboard size={24} />}
          title="页面不存在"
          description="你访问的页面可能已被移动或删除，请从仪表盘重新开始。"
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
