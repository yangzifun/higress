import store from '@/store';

const Footer: React.FC = () => {
  const currentYear = new Date().getFullYear();
  const [systemState] = store.useModel('system');
  const cleanVersion = (systemState.version || '').split('-dev')[0];

  return (
    <div style={{ textAlign: 'center', margin: 10, color: 'rgba(0,0,0,0.45)', fontSize: 12 }}>
      &copy; {currentYear} Higress{cleanVersion ? ` · v${cleanVersion}` : ''}
    </div>
  );
};

export default Footer;
