import ServiceWeightTable, { WeightedService } from '@/components/ServiceWeightTable';
import IconAction from '@/components/IconAction';
import { OptionItem } from '@/interfaces/common';
import { Consumer, CredentialType } from '@/interfaces/consumer';
import { DEFAULT_DOMAIN, Domain } from '@/interfaces/domain';
import { getRouteAction, RouteAction, stringToUpstreamService, upstreamServiceToString } from '@/interfaces/route';
import { Service } from '@/interfaces/service';
import { HistoryButton } from '@/components/HistoryButton';
import { getGatewayDomains, getGatewayServices } from '@/services';
import { getConsumers } from '@/services/consumer';
import { containsNonAscii, getOfficialSiteLink } from '@/utils';
import { MinusCircleOutlined, PlusOutlined, QuestionCircleOutlined, RedoOutlined } from '@ant-design/icons';
import { useRequest } from 'ahooks';
import { Button, Checkbox, Form, Input, InputNumber, message, Select, Space, Switch, Tooltip } from 'antd';
import { uniqueId } from "lodash";
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import FactorGroup from '../FactorGroup';
import KeyValueGroup from '../KeyValueGroup';

const { Option } = Select;

const MethodOptions = [
  { label: "GET", value: "GET" },
  { label: "POST", value: "POST" },
  { label: "PUT", value: "PUT" },
  { label: "DELETE", value: "DELETE" },
  { label: "OPTIONS", value: "OPTIONS" },
  { label: "HEAD", value: "HEAD" },
  { label: "PATCH", value: "PATCH" },
  { label: "TRACE", value: "TRACE" },
  { label: "CONNECT", value: "CONNECT" },
];

const RouteActionOptions = [
  { label: '转发', value: 'forward' },
  { label: '重定向', value: 'redirect' },
  { label: '固定响应', value: 'mock' },
  { label: '重写', value: 'rewrite' },
];

const RedirectStatusOptions = [
  { label: '301（永久重定向）', value: 301 },
  { label: '302（临时重定向）', value: 302 },
  { label: '307（临时重定向，保持请求方法）', value: 307 },
  { label: '308（永久重定向，保持请求方法）', value: 308 },
];

const RouteForm: React.FC = forwardRef((props, ref) => {
  const { t } = useTranslation();

  const { value } = props;
  const [form] = Form.useForm();
  // 当前动作：forward(转发,默认) / redirect(重定向) / mock(固定响应) / rewrite(重写)
  const action: RouteAction = Form.useWatch('action', form) || 'forward';
  const [serviceOptions, setServiceOptions] = useState<OptionItem[]>([]);
  const [domainOptions, setDomainOptions] = useState<OptionItem[]>([]);
  const [authConfig_enabled, setAuthConfigEnabled] = useState(false);
  const servicesRef = useRef(new Map());
  const { data: _services = [], refresh: refreshServices } = useRequest(getGatewayServices);
  const { data: _domains = [], refresh: refreshDomains } = useRequest(getGatewayDomains);

  // Validator for FactorGroup items (headers, urlParams)
  const validateFactorGroupItems = (_: unknown, values: Array<{ key?: string; matchType?: string; matchValue?: string }>) => {
    if (!Array.isArray(values)) {
      return Promise.resolve();
    }
    for (const item of values) {
      if (!item.key || !item.matchType || !item.matchValue) {
        return Promise.reject();
      }
      if (containsNonAscii(item.key) || containsNonAscii(item.matchValue)) {
        return Promise.reject();
      }
    }
    return Promise.resolve();
  };

  const [consumerList, setConsumerList] = useState<Consumer[]>([]);
  const [weightedServices, setWeightedServices] = useState<WeightedService[]>([]);
  const [editMode, setEditMode] = useState(false);
  // 端口快捷设置：目标服务 id + 自定义端口（端口列 InputNumber 位于 ServiceWeightTable，此处提供快捷入口）
  const [portShortcutTarget, setPortShortcutTarget] = useState<string | null>(null);
  const [customShortcutPort, setCustomShortcutPort] = useState<number | null>(null);

  const consumerResult = useRequest(getConsumers, {
    onSuccess: (result) => {
      const consumers = (result || []) as Consumer[];
      setConsumerList(consumers);
    },
  });

  useEffect(() => {
    form.resetFields();

    // Build service options
    const _serviceOptions: OptionItem[] = [];
    const serviceKeys = new Set<string>();
    // 按服务名聚合来源可用端口（同名服务可能注册多个端口，逐一列出供选择）
    const portsByName = new Map<string, Set<number>>();
    _services && _services.forEach(service => {
      if (service && service.name && service.port != null) {
        if (!portsByName.has(service.name)) {
          portsByName.set(service.name, new Set<number>());
        }
        portsByName.get(service.name)!.add(service.port);
      }
    });
    _services && _services.forEach(service => {
      const text = upstreamServiceToString(service);
      if (serviceKeys.has(text)) {
        // Ignore duplicated keys to avoid UI refresh issues.
        return;
      }
      serviceKeys.add(text);
      // 多端口服务在选项上展示全部可用端口；value 保持 name:port 不变，兼容既有选择/权重逻辑
      const ports = portsByName.get(service.name);
      const label = ports && ports.size > 1
        ? `${text}（可用端口：${Array.from(ports).sort((a, b) => a - b).join('、')}）`
        : text;
      _serviceOptions.push({ label, value: text });
      servicesRef.current.set(text, service);
    });
    setServiceOptions(_serviceOptions);

    // Build domain options
    const _domainOptions: OptionItem[] = [];
    _domains && (_domains as Domain[]).forEach(domain => {
      const { name } = domain;
      name !== DEFAULT_DOMAIN && _domainOptions.push({ label: name, value: name });
    });
    setDomainOptions(_domainOptions);

    if (value) {
      const { name, domains, path, headers, methods, urlParams, services, customConfigs, authConfig, redirect, mock, rewrite } = value;

      // Use explicit version check for edit mode detection
      const isEditing = value.version != null;
      setEditMode(isEditing);

      // Initialize weighted services from value
      const initialWeighted: WeightedService[] = services ? services.map((s, index) => ({
        id: uniqueId(`ws-${s.name}-${index}-`),
        name: s.name,
        port: s.port,
        weight: s.weight ?? 0,
      })) : [];
      setWeightedServices(initialWeighted);

      headers && headers.map((header) => {
        return { ...header, uid: uniqueId() };
      });
      urlParams && urlParams.map((query) => {
        return { ...query, uid: uniqueId() };
      });
      const customConfigArray = customConfigs ? Object.keys(customConfigs).map((key) => {
        return { uid: uniqueId(), key, value: customConfigs[key] };
      }) : [];
      const _authConfig_enabled = !!authConfig?.enabled;
      const _authConfig_allowedConsumers = authConfig?.allowedConsumers || [];
      form.setFieldsValue({
        name,
        domains: (Array.isArray(domains) ? domains : [domains]).filter(d => !!d),
        path: Object.assign({ ...path }, { ignoreCase: path.caseSensitive === false ? ['ignore'] : [] }),
        methods: methods || [],
        headers: headers || [],
        urlParams: urlParams || [],
        services: services ? services.map(upstreamServiceToString) : null,
        authConfig_enabled: _authConfig_enabled,
        authConfig_allowedConsumers: _authConfig_allowedConsumers,
        customConfigs: customConfigArray,
        // 从已有配置推断动作并回填各动作字段
        action: getRouteAction(value),
        redirect: { status: redirect?.status ?? 307, url: redirect?.url || '' },
        mock: { status: mock?.status ?? 200, content: mock?.content || '', headers: mock?.headers || [] },
        rewrite: { path: rewrite?.path || '', host: rewrite?.host || '' },
      });
      setAuthConfigEnabled(_authConfig_enabled);
    } else {
      // Reset when creating new route
      setWeightedServices([]);
      setEditMode(false);
    }

    return () => {
      setAuthConfigEnabled(false);
    };
  }, [_services, _domains, value, form]);

  // Handle service selection changes from Select component.
  // Select values are "name:port" keys; build weighted services with pure name + numeric port.
  const handleServicesChange = (selectedServiceKeys: string[]) => {
    const existingMap = new Map(
      weightedServices.map(s => [upstreamServiceToString({ name: s.name, port: s.port }), s] as const),
    );

    const newServices: WeightedService[] = selectedServiceKeys.map((key, index) => {
      const existing = existingMap.get(key);
      if (existing) {
        // Preserve existing service with its weight and (possibly overridden) port
        return { ...existing };
      }
      // New service: default port = the service's registered port
      const registered = servicesRef.current.get(key) as Service | undefined;
      const parsed = stringToUpstreamService(key);
      const name = registered?.name ?? parsed.name;
      const port = registered?.port ?? parsed.port;
      return {
        id: uniqueId(`ws-${name}-${index}-`),
        name,
        port,
        weight: 0, // Default weight, Table component will handle auto-distribution if in auto mode
      };
    });

    setWeightedServices(newServices);
  };

  // 端口快捷设置：将预置/自定义端口应用到所选目标服务，
  // 变更经由 weightedServices 同步到表单 services 字段与上方表格端口列。
  const applyPortShortcut = (port: number | null) => {
    if (!portShortcutTarget) {
      message.warning('请先选择要设置端口的服务');
      return;
    }
    const target = weightedServices.find(s => s.id === portShortcutTarget);
    if (!target) {
      message.warning('所选服务已不存在，请重新选择');
      setPortShortcutTarget(null);
      return;
    }
    if (port == null || !Number.isInteger(port) || port < 1 || port > 65535) {
      message.error('端口必须为 1-65535 的整数');
      return;
    }
    setWeightedServices(weightedServices.map(s => (s.id === portShortcutTarget ? { ...s, port } : s)));
    message.success(`已将服务 ${target.name} 的端口设置为 ${port}`);
  };

  // Sync weightedServices changes back to form services field
  // This ensures that when services are deleted from the weight table,
  // they are also removed from the Select component
  useEffect(() => {
    const currentFormServices = form.getFieldValue('services') || [];
    const weightedServiceKeys = weightedServices.map(s => upstreamServiceToString({ name: s.name, port: s.port }));

    // Check if the arrays are different
    const hasChanges = currentFormServices.length !== weightedServiceKeys.length ||
      currentFormServices.some((key: string) => !weightedServiceKeys.includes(key)) ||
      weightedServiceKeys.some((key: string) => !currentFormServices.includes(key));

    if (hasChanges) {
      form.setFieldsValue({ services: weightedServiceKeys });
    }
  }, [weightedServices, form]);

  useImperativeHandle(ref, () => ({
    reset: () => {
      form.resetFields();
      // Also clear the weighted services state so the ServiceWeightTable
      // doesn't retain stale data when re-opening the New Route dialog.
      setWeightedServices([]);
      setPortShortcutTarget(null);
      setCustomShortcutPort(null);
    },
    handleSubmit: async () => {
      const values = await form.validateFields();
      if (values.domains && !Array.isArray(values.domains)) {
        values.domains = [values.domains];
      }
      if (values.customConfigs) {
        const customConfigsObj = {};
        for (const config of values.customConfigs) {
          if (config.key) {
            customConfigsObj[config.key] = config.value || '';
          }
        }
        values.customConfigs = customConfigsObj;
      }
      const authConfig = { enabled: authConfig_enabled, allowedConsumers: null };
      const allowdConsumers = values.authConfig_allowedConsumers;
      authConfig.allowedConsumers = allowdConsumers && !Array.isArray(allowdConsumers) ? [allowdConsumers] : allowdConsumers;
      values.authConfig = authConfig;

      const routeAction: RouteAction = values.action || 'forward';
      delete values.action;

      // Validate backend ports (1-65535) and reject duplicate name:port upstreams
      const seenServiceKeys = new Set<string>();
      for (const ws of weightedServices) {
        if (ws.port != null && (!Number.isInteger(ws.port) || ws.port < 1 || ws.port > 65535)) {
          message.error(`Invalid port for service "${ws.name}": must be an integer in 1-65535.`);
          return Promise.reject(new Error('Invalid service port'));
        }
        const serviceKey = upstreamServiceToString({ name: ws.name, port: ws.port });
        if (seenServiceKeys.has(serviceKey)) {
          message.error(`Duplicate service "${serviceKey}". Each name:port may appear only once per route.`);
          return Promise.reject(new Error('Duplicate service'));
        }
        seenServiceKeys.add(serviceKey);
      }

      // Convert weighted services back to UpstreamService format (name + port + weight)
      values.services = weightedServices.map(ws => ({ name: ws.name, port: ws.port, weight: ws.weight }));

      // 按动作组装 redirect/mock/rewrite。非当前动作的配置显式置为 undefined，
      // 保证编辑时 {...currentRoute, ...route} 合并不会残留旧动作配置。
      // 非 forward 动作保留 services（后端 Route.validate 要求 services 非空）。
      if (routeAction === 'redirect') {
        values.redirect = { enabled: true, status: values.redirect?.status ?? 307, url: values.redirect?.url || '' };
        values.mock = undefined;
        values.rewrite = undefined;
      } else if (routeAction === 'mock') {
        const mockHeaders = (values.mock?.headers || [])
          .filter((h) => h && h.key)
          .map((h) => ({ key: h.key, value: h.value ?? '' }));
        values.mock = {
          enabled: true,
          status: values.mock?.status ?? 200,
          content: values.mock?.content ?? '',
          ...(mockHeaders.length ? { headers: mockHeaders } : {}),
        };
        values.redirect = undefined;
        values.rewrite = undefined;
      } else if (routeAction === 'rewrite') {
        const rewritePath = values.rewrite?.path || '';
        const rewriteHost = values.rewrite?.host || '';
        if (!rewritePath && !rewriteHost) {
          message.error(t('plugins.builtIns.rewrite.missingParamError'));
          return Promise.reject(new Error('Rewrite requires path or host'));
        }
        values.rewrite = { enabled: true, path: rewritePath, host: rewriteHost };
        values.redirect = undefined;
        values.mock = undefined;
      } else {
        values.redirect = undefined;
        values.mock = undefined;
        values.rewrite = undefined;
      }

      return values;
    },
  }));

  return (
    <Form
      form={form}
      layout="vertical"
    >
      <Form.Item
        label={t('route.routeForm.routeName')}
        required
        name="name"
        tooltip={t('route.routeForm.routeNameTip')}
        rules={[
          {
            required: true,
            pattern: /^[a-z0-9][a-z0-9.-]*$/,
            message: t('route.routeForm.routeNameRequired'),
          },
        ]}
      >
        <Input
          showCount
          allowClear
          disabled={value}
          maxLength={63}
          placeholder={t('route.routeForm.routeNamePlaceholder')}
        />
      </Form.Item>
      <Form.Item
        label={t('route.routeForm.domain')}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <Form.Item
            name="domains"
            noStyle
          >
            <Select
              showSearch
              allowClear
              mode="multiple"
              placeholder={t('route.routeForm.domainSearchPlaceholder')}
              options={domainOptions}
              style={{ flex: 1 }}
            />
          </Form.Item>
          {/* 刷新钮补 Tooltip + aria（契约 §1.3.4） */}
          <Tooltip title={t('misc.refresh', '刷新')}>
            <Button
              style={{ marginLeft: 8 }}
              onClick={refreshDomains}
              icon={<RedoOutlined />}
              aria-label={t('misc.refresh', '刷新')}
            />
          </Tooltip>
        </div>
      </Form.Item>
      <Form.Item
        label={t('route.routeForm.matchType')}
        required
        tooltip={t('route.routeForm.matchTypeTooltip')}
      >
        <Form.Item label={t('route.routeForm.path')} required>
          {/* Input.Group 已弃用，迁移 Space.Compact（契约 §5.8） */}
          <Space.Compact style={{ width: '100%' }}>
            <Form.Item
              name={['path', 'matchType']}
              noStyle
              rules={[
                {
                  required: true,
                  message: t('route.routeForm.pathPredicateRequired'),
                },
              ]}
            >
              <Select
                style={{ width: '20%' }}
                placeholder={t('route.routeForm.matchType')}
              >
                <Option value="PRE">{t('route.matchTypes.PRE')}</Option>
                <Option value="EQUAL">{t('route.matchTypes.EQUAL')}</Option>
                <Option value="REGULAR">{t('route.matchTypes.REGULAR')}</Option>
              </Select>
            </Form.Item>
            <Form.Item
              name={['path', 'matchValue']}
              noStyle
              rules={[
                {
                  required: true,
                  message: t('route.routeForm.pathMatcherRequired'),
                },
              ]}
            >
              <Input style={{ width: '60%' }} placeholder={t('route.routeForm.pathMatcherPlacedholder')} />
            </Form.Item>
            <Form.Item
              name={['path', 'ignoreCase']}
              noStyle
            >
              <Checkbox.Group
                options={[
                  {
                    label: t('route.routeForm.caseInsensitive'), value: 'ignore',
                  },
                ]}
                style={{ width: '18%', display: 'inline-flex', marginLeft: 12, marginTop: 4 }}
              />
            </Form.Item>
          </Space.Compact>
        </Form.Item>
        <Form.Item
          label={t('route.routeForm.method')}
          name="methods"
        >
          <Select
            mode="multiple"
            allowClear
            style={{ width: '100%' }}
            placeholder={t('route.routeForm.methodMatcherPlaceholder')}
            options={MethodOptions}
          />
        </Form.Item>
        <Form.Item
          label={t('route.routeForm.header')}
          name="headers"
          tooltip={t('route.routeForm.headerTooltip')}
          rules={[{ validator: validateFactorGroupItems }]}
        >
          <FactorGroup />
        </Form.Item>
        <Form.Item
          label={t('route.routeForm.query')}
          name="urlParams"
          tooltip={t('route.routeForm.queryTooltip')}
          rules={[{ validator: validateFactorGroupItems }]}
        >
          <FactorGroup />
        </Form.Item>
        <Form.Item
          name="authConfig_enabled"
          label={t('aiRoute.routeForm.label.authConfig')} // {/* 请求认证设置 */}
          valuePropName="checked"
          initialValue={false}
          extra={t('aiRoute.routeForm.label.authConfigExtra')}
        >
          <Switch onChange={e => {
            setAuthConfigEnabled(e)
          }}
          />
        </Form.Item>
        <Form.Item
          label={t('misc.authType')}
          name="authType"
          initialValue={CredentialType.KEY_AUTH.key}
          extra={t('misc.keyAuthOnlyTip')}
        >
          <Select disabled>
            {
              Object.values(CredentialType).filter(ct => !!ct.enabled).map(ct => (
                <Select.Option key={ct.key} value={ct.key}>{ct.displayName}</Select.Option>
              ))
            }
          </Select>
        </Form.Item>
        <Form.Item
          label={t('aiRoute.routeForm.label.authConfigList')}
          extra={(<HistoryButton text={t('consumer.create')} path={"/consumer"} />)}
        >
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <Form.Item
              name="authConfig_allowedConsumers"
              noStyle
            >
              <Select
                allowClear
                mode="multiple"
                placeholder={t('aiRoute.routeForm.label.authConfigList')}
                style={{ flex: 1 }}
              >
                {consumerList.map((item) => (
                  <Select.Option key={String(item.name)} value={item.name}>{item.name}</Select.Option>
                ))}
              </Select>
            </Form.Item>
            {/* 刷新钮补 Tooltip + aria（契约 §1.3.4） */}
            <Tooltip title={t('misc.refresh', '刷新')}>
              <Button
                style={{ marginLeft: 8 }}
                onClick={() => consumerResult.run()}
                icon={<RedoOutlined />}
                aria-label={t('misc.refresh', '刷新')}
              />
            </Tooltip>
          </div>
        </Form.Item>
        <Form.Item
          label={
            <>
              {t('route.routeForm.customConfigs')}
              <Tooltip title={t('route.routeForm.customConfigsTip')}>
                <a href={`${getOfficialSiteLink("/docs/latest/user/annotation-use-case")}`} target="_blank">
                  <QuestionCircleOutlined className="ant-form-item-tooltip" />
                </a>
              </Tooltip>
            </>
          }
          name="customConfigs"
        >
          <KeyValueGroup />
        </Form.Item>
        <Form.Item
          label="动作"
          name="action"
          initialValue="forward"
          tooltip="选择路由匹配后的处理动作：转发到目标服务、重定向、返回固定响应或重写请求"
        >
          <Select options={RouteActionOptions} />
        </Form.Item>
        {action === 'forward' && (
          <>
            <Form.Item
              label={t('route.routeForm.targetService')}
              required
            >
              <div style={{ display: 'flex', alignItems: 'center' }}>
                <Form.Item
                  name="services"
                  noStyle
                  rules={[
                    {
                      required: true,
                      message: t('route.routeForm.targetServiceRequired') || '',
                    },
                  ]}
                >
                  <Select
                    mode="multiple"
                    showSearch
                    allowClear
                    placeholder={t('route.routeForm.targetServiceNamedPlaceholder')}
                    options={serviceOptions}
                    onChange={handleServicesChange}
                    style={{ flex: 1 }}
                  />
                </Form.Item>
                {/* 刷新钮补 Tooltip + aria（契约 §1.3.4） */}
                <Tooltip title={t('misc.refresh', '刷新')}>
                  <Button
                    style={{ marginLeft: 8 }}
                    onClick={refreshServices}
                    icon={<RedoOutlined />}
                    aria-label={t('misc.refresh', '刷新')}
                  />
                </Tooltip>
              </div>
            </Form.Item>
            <Form.Item>
              <ServiceWeightTable
                value={weightedServices}
                onChange={setWeightedServices}
                disabled={false}
                autoMode={!editMode}
              />
            </Form.Item>
            {weightedServices.length > 0 && (
              <Form.Item
                label="端口快捷设置"
                tooltip="选择目标服务后，点击预置端口（80/443/8080/8443）直接应用，或输入自定义端口后点击应用；端口变更会同步到上方表格的端口列"
              >
                <Space wrap>
                  <Select
                    style={{ width: 300 }}
                    placeholder="选择要设置端口的服务"
                    showSearch
                    optionFilterProp="label"
                    value={weightedServices.some(s => s.id === portShortcutTarget) ? portShortcutTarget : undefined}
                    onChange={(v) => setPortShortcutTarget(v)}
                    options={weightedServices.map(ws => ({
                      value: ws.id,
                      label: `${ws.name}（当前端口：${ws.port != null ? ws.port : '未设置'}）`,
                    }))}
                  />
                  {[80, 443, 8080, 8443].map(p => (
                    <Button key={p} onClick={() => applyPortShortcut(p)}>{p}</Button>
                  ))}
                  <InputNumber
                    min={1}
                    max={65535}
                    precision={0}
                    placeholder="自定义端口"
                    style={{ width: 140 }}
                    value={customShortcutPort}
                    onChange={(v) => setCustomShortcutPort(v)}
                    onPressEnter={() => applyPortShortcut(customShortcutPort)}
                  />
                  <Button type="primary" onClick={() => applyPortShortcut(customShortcutPort)}>应用</Button>
                </Space>
              </Form.Item>
            )}
          </>
        )}
        {action === 'redirect' && (
          <>
            <Form.Item
              label="重定向状态码"
              name={['redirect', 'status']}
              initialValue={307}
              rules={[{ required: true, message: '请选择重定向状态码' }]}
            >
              <Select options={RedirectStatusOptions} />
            </Form.Item>
            <Form.Item
              label="目标URL"
              name={['redirect', 'url']}
              rules={[{ required: true, whitespace: true, message: '请输入重定向目标URL' }]}
            >
              <Input placeholder="例如：https://example.com/new-path" allowClear />
            </Form.Item>
          </>
        )}
        {action === 'mock' && (
          <>
            <Form.Item
              label="响应状态码"
              name={['mock', 'status']}
              initialValue={200}
              rules={[{ required: true, message: '请输入响应状态码' }]}
            >
              <InputNumber min={100} max={599} precision={0} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item
              label="响应体"
              name={['mock', 'content']}
            >
              <Input.TextArea rows={4} placeholder="请输入固定响应的内容，可为空" />
            </Form.Item>
            <Form.Item label="响应头（可选）">
              <Form.List name={['mock', 'headers']}>
                {(fields, { add, remove }) => (
                  <>
                    {fields.map(({ key, name, ...restField }) => (
                      <Space key={key} style={{ display: 'flex', marginBottom: 8 }} align="baseline">
                        <Form.Item
                          {...restField}
                          name={[name, 'key']}
                          rules={[{ required: true, message: '请输入Header Key' }]}
                          style={{ marginBottom: 0 }}
                        >
                          <Input placeholder="Header Key" style={{ width: 200 }} />
                        </Form.Item>
                        <Form.Item
                          {...restField}
                          name={[name, 'value']}
                          rules={[{ required: true, message: '请输入Header Value' }]}
                          style={{ marginBottom: 0 }}
                        >
                          <Input placeholder="Header Value" style={{ width: 260 }} />
                        </Form.Item>
                        {/* 表单行内删除统一图标化（契约 §1.3.4） */}
                        <IconAction icon={<MinusCircleOutlined />} tip="删除响应头" danger onClick={() => remove(name)} />
                      </Space>
                    ))}
                    <Button type="dashed" onClick={() => add()} block icon={<PlusOutlined />}>
                      添加响应头
                    </Button>
                  </>
                )}
              </Form.List>
            </Form.Item>
          </>
        )}
        {action === 'rewrite' && (
          <>
            <Form.Item
              label={t('plugins.builtIns.rewrite.rewritePath')}
              name={['rewrite', 'path']}
              extra={t('plugins.builtIns.rewrite.missingParamError')}
            >
              <Input placeholder={t('plugins.builtIns.rewrite.rewritePathPlaceholder')} maxLength={1024} allowClear />
            </Form.Item>
            <Form.Item
              label={t('plugins.builtIns.rewrite.rewriteHost')}
              name={['rewrite', 'host']}
            >
              <Input placeholder={t('plugins.builtIns.rewrite.rewriteHostPlaceholder')} maxLength={1024} allowClear />
            </Form.Item>
          </>
        )}
      </Form.Item>
    </Form>
  );
});

RouteForm.displayName = 'RouteForm';

export default RouteForm;
