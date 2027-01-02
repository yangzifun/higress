import { WasmPluginData } from '@/interfaces/wasm-plugin';
import { createWasmPlugin, deleteWasmPlugin, getGatewayRouteDetail, updateWasmPlugin } from '@/services';
import { getAiRoute } from '@/services/ai-route';
import { GAP } from '@/components/tokens';
import { ArrowLeftOutlined, RedoOutlined } from '@ant-design/icons';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Button, Input, Space, Spin, Tooltip, Typography, message } from 'antd';
import { history, useSearchParams } from 'ice';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import PluginDrawer from './components/PluginDrawer';
import PluginList, { ListRef } from './components/PluginList';
import { WasmFormRef, WasmPluginDrawer } from './components/Wasm';
import styles from './index.module.css';
import { QueryType } from './utils';

const QUERY_TYPE_2_BACK_PATH = {};
QUERY_TYPE_2_BACK_PATH[QueryType.ROUTE] = '/route';
QUERY_TYPE_2_BACK_PATH[QueryType.DOMAIN] = '/domain';
QUERY_TYPE_2_BACK_PATH[QueryType.AI_ROUTE] = '/route';

export default function RouteConfig() {
  const { t } = useTranslation();

  const [routeDetail, setRouteDetail] = useState<object | null>();
  const [aiRouteDetail, setAiRouteDetail] = useState<object | null>();
  const [searchParams] = useSearchParams();
  const [keyword, setKeyword] = useState('');

  const wasmFormRef = useRef<WasmFormRef>();
  const listRef = useRef<ListRef>();
  let pluginDrawerRef = useRef({
    onOpen: (_key) => { },
  });
  const name = searchParams.get('name');
  const type = searchParams.get('type') || '';

  const handleClickPlugin = (activeItem: Object) => {
    pluginDrawerRef?.current?.onOpen(activeItem);
  };

  const handleBack = () => {
    const path = QUERY_TYPE_2_BACK_PATH[type];
    path && history?.push(path);
  };

  const pageHeader = useMemo(() => {
    if (type) {
      return { title: t('plugins.title'), subTitle: `${t(`plugins.subTitle.${type}`)}${name}` };
    }
    return { title: '', subTitle: '' };
  }, [type, name]);

  const { loading: routeLoading, run: loadRouteDetail } = useRequest(getGatewayRouteDetail, {
    manual: true,
    onSuccess: (res) => {
      setRouteDetail(res || {});
    },
  });

  const { loading: aiRouteLoading, run: loadAiRouteDetail } = useRequest(getAiRoute, {
    manual: true,
    onSuccess: (res) => {
      setAiRouteDetail(res || {});
    },
  });

  const onEdit = (v: WasmPluginData) => {
    wasmFormRef.current?.open(v);
  };

  const formOperatorBack = () => {
    wasmFormRef.current?.close();
    listRef.current?.refresh();
  };

  const onDelete = (v: string) => {
    deleteWasmPlugin(v).then(() => {
      message.success(t('plugins.deleteSuccess'));
      formOperatorBack();
    });
  };

  const onSubmitWasm = (val: WasmPluginData, isEdit: boolean) => {
    if (isEdit) {
      updateWasmPlugin(val.name, val).then(() => {
        message.success(t('plugins.updateSuccess'));
        formOperatorBack();
      });
    } else {
      createWasmPlugin(val).then(() => {
        message.success(t('plugins.addSuccess'));
        formOperatorBack();
      });
    }
  };

  const init = () => {
    if (name) {
      if (type === QueryType.ROUTE) {
        loadRouteDetail(name);
      } else if (type === QueryType.AI_ROUTE) {
        loadAiRouteDetail(name);
      }
    }
    listRef.current?.refresh();
  };

  useEffect(() => {
    init();
  }, [name]);

  return (
    <div className={styles.routeConfig}>
      <Spin spinning={routeLoading || aiRouteLoading}>
        <PageContainer>
          {/* 自定义白底页头已删除（顶栏已有标题，§3.19）；返回导航与上下文说明并入工具条左侧。
              页面工具条去白底/固定高 64，主操作右对齐置顶（契约 §1.3.2）。 */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: GAP,
              flexWrap: 'wrap',
              marginBottom: GAP,
            }}
          >
            <Space size={8}>
              {!!pageHeader.title && (
                <>
                  <Button icon={<ArrowLeftOutlined />} onClick={handleBack} aria-label={t('misc.return')} />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>{pageHeader.subTitle}</Typography.Text>
                </>
              )}
            </Space>
            <Space size={8} wrap>
              <Input.Search
                allowClear
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索插件名称、标识或描述"
                aria-label="搜索插件"
                style={{ width: 280 }}
              />
              <Button
                type="primary"
                onClick={() => {
                  wasmFormRef?.current?.open();
                }}
              >
                {t('plugins.addPlugin')}
              </Button>
              <Tooltip title={t('misc.refresh', '刷新')}>
                <Button
                  icon={<RedoOutlined />}
                  aria-label={t('misc.refresh', '刷新')}
                  onClick={() => {
                    listRef.current?.refresh();
                  }}
                />
              </Tooltip>
            </Space>
          </div>
          <PluginList
            onOpen={handleClickPlugin}
            data={routeDetail}
            ref={listRef}
            onEdit={onEdit}
            onDelete={onDelete}
            keyword={keyword}
          />
          <PluginDrawer pluginDrawerRef={pluginDrawerRef} routeDetail={routeDetail} aiRouteDetail={aiRouteDetail} onSuccess={init} />
          <WasmPluginDrawer ref={wasmFormRef} onSubmit={onSubmitWasm} />
        </PageContainer>
      </Spin>
    </div>
  );
}
