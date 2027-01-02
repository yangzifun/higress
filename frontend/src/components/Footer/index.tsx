import store from '@/store';

const Footer: React.FC = () => {
  const currentYear = new Date().getFullYear();
  const [systemState] = store.useModel('system');
  const cleanVersion = (systemState.version || '').split('-dev')[0];

  return (
    // 页脚弱文字色走主题变量；品牌文案统一「ALB 控制台」（与侧栏 logo 栏一致）。
    <div style={{ textAlign: 'center', margin: 10, color: 'var(--hg-text-muted)', fontSize: 12 }}>
      &copy; {currentYear} ALB 控制台{cleanVersion ? ` · v${cleanVersion}` : ''}
    </div>
  );
};

export default Footer;
