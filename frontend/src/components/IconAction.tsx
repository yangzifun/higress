/*
 * Copyright (c) 2022-2025 Alibaba Group Holding Ltd.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
 * an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
 * specific language governing permissions and limitations under the License.
 */
import { Button, Popconfirm, Tooltip } from 'antd';
import React from 'react';

// Icon-only table row action: no visible text, meaning conveyed via tooltip + aria-label.
export interface IconActionProps {
  icon: React.ReactNode;
  tip: string;
  onClick?: (e?: React.MouseEvent<HTMLElement>) => void;
  danger?: boolean;
  disabled?: boolean;
  loading?: boolean;
}

const IconAction: React.FC<IconActionProps> = ({ icon, tip, onClick, danger, disabled, loading }) => (
  <Tooltip title={tip}>
    <Button
      type="text"
      size="small"
      icon={icon}
      onClick={onClick}
      danger={danger}
      disabled={disabled}
      loading={loading}
      aria-label={tip}
    />
  </Tooltip>
);

// Icon-only destructive action wrapped in a Popconfirm (replaces text 删除 links).
export interface IconConfirmActionProps extends IconActionProps {
  confirmTitle: string;
  confirmDescription?: string;
  onConfirm: () => void;
}

export const IconConfirmAction: React.FC<IconConfirmActionProps> = ({
  icon, tip, danger = true, disabled, confirmTitle, confirmDescription, onConfirm,
}) => (
  <Popconfirm
    title={confirmTitle}
    description={confirmDescription}
    onConfirm={onConfirm}
    okText="确定"
    cancelText="取消"
    disabled={disabled}
  >
    <Tooltip title={tip}>
      <Button type="text" size="small" icon={icon} danger={danger} disabled={disabled} aria-label={tip} />
    </Tooltip>
  </Popconfirm>
);

export default IconAction;