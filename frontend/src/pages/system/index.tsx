import CodeEditor, { CodeEditorRef } from '@/components/CodeEditor';
import { Mode } from '@/interfaces/config';
import { getHigressConfig, updateHigressConfig } from '@/services/system';
import store from '@/store';
import { stripTrailingSpaces } from '@/utils';
import { getConfigDraftStorageKey } from '@/utils/configDraft';
import { PageContainer } from '@ant-design/pro-components';
import { useRequest } from 'ahooks';
import { Alert, Button, Card, Form, message } from 'antd';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const SystemSettings: React.FC = () => {
  const { t } = useTranslation();

  const [userState] = store.useModel('user');
  const configDraftStorageKey = userState.currentUser.name
    ? getConfigDraftStorageKey(userState.currentUser.name)
    : null;
  const [loaded, setLoaded] = useState<boolean>(false);
  const [configYaml, setConfigYaml] = useState<string>(() => {
    if (configDraftStorageKey) {
      return sessionStorage.getItem(configDraftStorageKey) || '';
    }
    return '';
  });
  const [mode, setMode] = useState<string>(Mode.K8S);
  const [form] = Form.useForm();
  const codeEditorRef = useRef<CodeEditorRef>();

  const [configModel] = store.useModel('config');
  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    setMode(properties.mode || Mode.K8S);
  }, [configModel]);

  useRequest(getHigressConfig, {
    onSuccess: (result, params) => {
      setLoaded(true);
      const draft = configDraftStorageKey ? sessionStorage.getItem(configDraftStorageKey) : null;
      if (draft !== null) {
        message.info(t('system.higress-config.draftRestored'));
      } else {
        setConfigYaml(result);
      }
    },
  });

  const handleSubmit = async () => {
    try {
      const cleanedConfigYaml = stripTrailingSpaces(configYaml);
      if (configDraftStorageKey) {
        sessionStorage.setItem(configDraftStorageKey, configYaml);
      }
      const updatedConfigYaml = await updateHigressConfig(cleanedConfigYaml);
      if (configDraftStorageKey) {
        sessionStorage.removeItem(configDraftStorageKey);
      }
      setConfigYaml(updatedConfigYaml);
      codeEditorRef.current?.pushContent(updatedConfigYaml);
      message.success(t('plugins.saveSuccess'));
    } catch (errInfo) {
      console.log('Update higress-config failed.', errInfo);
    }
  };

  return (
    <PageContainer>
      <Form form={form}>
        <Card
          title={t('system.higress-config.title')}
          style={{ borderRadius: 8 }}
          styles={{ body: { padding: 16 } }}
        >
          <Form.Item style={{ marginBottom: 16 }}>
            <CodeEditor
              defaultValue={configYaml}
              ref={codeEditorRef}
              editorHeight="480px"
              onChange={(val) => {
                setConfigYaml(val);
              }}
            />
          </Form.Item>
          <Alert
            type="warning"
            showIcon
            message={t(mode === Mode.K8S ? 'system.higress-config.note_k8s' : 'system.higress-config.note_standalone')}
          />
        </Card>
        <div
          style={{
            position: 'sticky',
            bottom: 0,
            zIndex: 10,
            display: 'flex',
            justifyContent: 'flex-end',
            background: '#fff',
            borderTop: '1px solid #f0f0f0',
            borderRadius: 8,
            padding: '12px 16px',
            marginTop: 16,
          }}
        >
          <Button type="primary" disabled={!configYaml} onClick={handleSubmit}>
            {t('misc.submit')}
          </Button>
        </div>
      </Form>
    </PageContainer>
  );
};

export default SystemSettings;
