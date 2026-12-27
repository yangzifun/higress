import {
  AlertOutlined,
  ApiOutlined,
  AuditOutlined,
  BranchesOutlined,
  ClusterOutlined,
  CodeOutlined,
  DashboardOutlined,
  DeploymentUnitOutlined,
  FieldTimeOutlined,
  FileTextOutlined,
  FullscreenExitOutlined,
  GlobalOutlined,
  KeyOutlined,
  LockOutlined,
  MonitorOutlined,
  NodeIndexOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
  SecurityScanOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  ToolOutlined,
  UnorderedListOutlined,
  UserOutlined,
  WindowsOutlined,
} from '@ant-design/icons';

export default {
  route: {
    path: '/',
    routes: [
      {
        name: 'init.title',
        path: '/init',
        hideFromMenu: true,
        usePureLayout: true,
      },
      {
        name: 'login.title',
        path: '/login',
        hideFromMenu: true,
        usePureLayout: true,
      },
      {
        name: '',
        path: '/user',
        hideFromMenu: true,
        children: [
          {
            name: 'user.changePassword.title',
            path: '/user/changePassword',
          },
        ],
      },
      {
        name: 'menu.dashboard',
        path: '/dashboard',
        icon: <DashboardOutlined />,
      },
      {
        name: 'menu.listeners',
        path: '/listeners',
        icon: <ApiOutlined />,
      },
      {
        name: 'menu.forwardRules',
        path: '/route',
        icon: <DeploymentUnitOutlined />,
      },
      {
        name: 'menu.targetGroup',
        path: '/target-group',
        icon: <ClusterOutlined />,
      },
      {
        name: 'menu.domainManagement',
        path: '/domain',
        icon: <GlobalOutlined />,
      },
      {
        name: 'menu.certManagement',
        path: '/tls-certificate',
        icon: <SafetyCertificateOutlined />,
      },
      {
        name: 'menu.consumerManagement',
        path: '/consumer',
        icon: <UserOutlined />,
      },
      {
        name: 'menu.waf',
        path: '/waf',
        icon: <SafetyOutlined />,
      },
      {
        name: 'menu.auth',
        path: '/auth',
        icon: <KeyOutlined />,
      },
      {
        name: 'menu.bot',
        path: '/bot',
        icon: <RobotOutlined />,
      },
      {
        name: 'menu.access',
        path: '/access',
        icon: <LockOutlined />,
      },
      {
        name: 'menu.rateLimit',
        path: '/rate-limit',
        icon: <FieldTimeOutlined />,
      },
      {
        name: 'menu.pluginManagement',
        path: '/plugin',
        icon: <WindowsOutlined />,
      },
      {
        name: 'menu.logs',
        path: '/logs',
        icon: <FileTextOutlined />,
      },
      {
        name: 'menu.tracing',
        path: '/tracing',
        icon: <NodeIndexOutlined />,
      },
      {
        name: 'menu.alerts',
        path: '/alerts',
        icon: <AlertOutlined />,
      },
      {
        name: 'menu.gray',
        path: '/gray',
        icon: <BranchesOutlined />,
      },
      {
        name: 'menu.cache',
        path: '/cache',
        icon: <ThunderboltOutlined />,
      },
      {
        name: 'menu.iac',
        path: '/iac',
        icon: <CodeOutlined />,
      },
      {
        name: 'menu.audit',
        path: '/audit',
        icon: <AuditOutlined />,
      },
      {
        name: 'menu.systemSettings',
        path: '/system',
        icon: <SettingOutlined />,
      },
      // Legacy pages: keep paths and page titles reachable, hidden from the ALB menu.
      {
        name: 'menu.serviceSources',
        path: '/service-source',
        icon: <FullscreenExitOutlined />,
        hideFromMenu: true,
      },
      {
        name: 'menu.serviceList',
        path: '/service',
        icon: <UnorderedListOutlined />,
        hideFromMenu: true,
      },
    ],
  },
};
