import { distributeWeightsEqually } from '@/interfaces/route';
import IconAction from '@/components/IconAction';
import { GAP } from '@/components/tokens';
import { MinusCircleOutlined, WarningOutlined } from '@ant-design/icons';
import { Alert, Button, InputNumber, Space, Table, Tooltip, Typography } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const { Text } = Typography;

export interface WeightedService {
  id: string;
  name: string;
  port?: number;
  weight: number;
}

export interface ServiceWeightTableProps {
  value?: WeightedService[];
  onChange?: (services: WeightedService[]) => void;
  disabled?: boolean;
  /** If true, start in auto mode (auto-distribute on changes) */
  /** If false, start in manual mode (preserve weights, new services = 0) */
  autoMode?: boolean;
}

/** Helper to compare arrays efficiently */
const arraysEqual = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

function ServiceWeightTable({
  value = [],
  onChange,
  disabled = false,
  autoMode: initialAutoMode = false,
}: ServiceWeightTableProps) {
  const { t } = useTranslation();
  // Track if we're in auto mode (auto-distribute on service count changes)
  const [isAutoMode, setIsAutoMode] = useState(initialAutoMode);
  // Track previous service identities (ids) to detect additions/removals.
  // Ids are stable per upstream, so this stays correct when the same service
  // appears on multiple ports and does not re-distribute weights on port edits.
  const prevServiceIdsRef = useRef<string[]>([]);

  const { sum, isValid } = useMemo(() => {
    const total = value.reduce((acc, s) => {
      // Clamp weight to valid range
      const weight = Math.max(0, Math.min(100, s.weight || 0));
      return acc + weight;
    }, 0);
    return { sum: total, isValid: total === 100 };
  }, [value]);

  // Handle service list changes (additions/removals)
  useEffect(() => {
    let aborted = false;

    if (!onChange) {
      return () => { aborted = true; };
    }

    if (value.length === 0) {
      setIsAutoMode(true);
      return () => { aborted = true; };
    }

    const currentIds = value.map(s => s.id);
    const prevIds = prevServiceIdsRef.current;

    // Skip if no change
    if (arraysEqual(currentIds, prevIds)) {
      return () => { aborted = true; };
    }

    // Detect what changed
    const addedIds = currentIds.filter(id => !prevIds.includes(id));
    const removedIds = prevIds.filter(id => !currentIds.includes(id));

    // Sync update ref so we don't re-process the same diff
    prevServiceIdsRef.current = [...currentIds];

    let timer: number | null = null;

    if (addedIds.length > 0 || removedIds.length > 0) {
      if (isAutoMode) {
        // Auto mode: redistribute equally
        const weights = distributeWeightsEqually(value.length);
        timer = window.setTimeout(() => {
          if (aborted) {
            return;
          }
          onChange(value.map((s, index) => ({
            ...s,
            weight: weights[index] || 0,
          })));
        }, 0);
      } else {
        // Manual mode: new services get 0, removed services are already filtered out
        // Just ensure new services have weight 0
        const hasNewServices = addedIds.length > 0 && addedIds.some(id => {
          const svc = value.find(s => s.id === id);
          return svc && (svc.weight === undefined || svc.weight === null);
        });
        if (hasNewServices) {
          timer = window.setTimeout(() => {
            if (aborted) {
              return;
            }
            onChange(value.map(s => ({
              ...s,
              weight: s.weight ?? 0,
            })));
          }, 0);
        }
      }
    }

    return () => {
      aborted = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [value, isAutoMode, onChange]);

  const handleWeightChange = useCallback((id: string, newWeight: number) => {
    // Switch to manual mode when user manually edits weight
    setIsAutoMode(false);
    if (onChange) {
      const newServices = value.map(s => {
        return s.id === id ? { ...s, weight: Math.max(0, Math.min(100, newWeight)) } : s
      });
      onChange(newServices);
    }
  }, [onChange, value]);

  const handlePortChange = useCallback((id: string, newPort: number | null) => {
    if (onChange) {
      const newServices = value.map(s => {
        return s.id === id ? { ...s, port: newPort == null ? undefined : newPort } : s;
      });
      onChange(newServices);
    }
  }, [onChange, value]);

  const handleDelete = useCallback((id: string) => {
    if (onChange) {
      const newServices = value.filter(s => s.id !== id);
      onChange(newServices);
      // Note:
      // In auto mode, useEffect will redistribute weights after deletion
      // In manual mode, remaining services keep their weights
    }
  }, [onChange, value]);

  const handleEqualDistribution = useCallback(() => {
    setIsAutoMode(true);
    if (onChange && value.length > 0) {
      const weights = distributeWeightsEqually(value.length);
      const newServices = value.map((s, index) => ({
        ...s,
        weight: weights[index] || 0,
      }));
      onChange(newServices);
    }
  }, [onChange, value]);

  const columns = useMemo(() => [
    {
      title: t('route.weightTable.serviceName'),
      dataIndex: 'name',
      key: 'name',
      render: (text: string) => <Text>{text}</Text>,
    },
    {
      title: t('service.columns.port'),
      dataIndex: 'port',
      key: 'port',
      width: 130,
      render: (_: unknown, record: WeightedService) => (
        <InputNumber
          min={1}
          max={65535}
          precision={0}
          value={record.port}
          onChange={(val) => handlePortChange(record.id, val)}
          disabled={disabled}
          style={{ width: 100 }}
        />
      ),
    },
    {
      title: t('route.weightTable.weight'),
      dataIndex: 'weight',
      key: 'weight',
      width: 150,
      render: (_: unknown, record: WeightedService) => (
        <Space>
          <InputNumber
            min={0}
            max={100}
            value={record.weight}
            onChange={(val) => handleWeightChange(record.id, val || 0)}
            disabled={disabled}
            style={{ width: 80 }}
          />
          <Text type="secondary">%</Text>
          {record.weight === 0 && (
            <Tooltip title={t('route.weightTable.zeroWeightWarning')}>
              {/* 零权重警示色走语义变量（峰巢对齐 §3.6） */}
              <WarningOutlined style={{ color: 'var(--hg-warning)' }} />
            </Tooltip>
          )}
        </Space>
      ),
    },
    {
      title: t('route.weightTable.action'),
      key: 'action',
      width: 80,
      render: (_: unknown, record: WeightedService) => (
        value.length > 0 && (
          // 删除统一 IconAction（Tooltip + aria 内置，契约 §1.3.4）
          <IconAction
            icon={<MinusCircleOutlined />}
            tip={String(t('route.weightTable.delete'))}
            danger
            onClick={() => handleDelete(record.id)}
            disabled={disabled}
          />
        )
      ),
    },
  ], [t, disabled, value.length, handleWeightChange, handlePortChange, handleDelete]);

  // Return nothing when service list is empty
  if (value.length === 0) {
    return null;
  }

  return (
    <div>
      {
        !isValid && (
          <Alert
            message={t('route.weightTable.invalidSum', { sum })}
            type="error"
            showIcon
            style={{ marginBottom: GAP }}
          />
        )
      }

      <Table
        dataSource={value}
        columns={columns}
        pagination={false}
        size="middle"
        rowKey="id"
        style={{ marginBottom: GAP }}
      />

      <Space>
        <Button
          onClick={handleEqualDistribution}
          disabled={disabled || value.length <= 1}
        >
          {t('route.weightTable.equalDistribution')}
        </Button>
        <Text type={isValid ? 'secondary' : 'danger'}>
          {t('route.weightTable.sumLabel', { sum })}
        </Text>
      </Space>
    </div>
  );
}

export default ServiceWeightTable;
