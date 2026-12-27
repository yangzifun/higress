import { definePageConfig, useNavigate } from 'ice';
import { useEffect } from "react";
import store from '@/store';
import { INDEX_REDIRECT_TARGET } from '@/interfaces/config';

export default function SourcePage() {
  const [configModel] = store.useModel('config');
  const navigate = useNavigate();

  useEffect(() => {
    const properties = configModel ? configModel.properties : {};
    let redirectTarget = properties[INDEX_REDIRECT_TARGET] || '/route';
    // AI gateway / MCP pages are removed in this build; never land on a deleted route.
    if (/^\/(ai|mcp)(\/|$)/.test(redirectTarget)) {
      redirectTarget = '/route';
    }
    navigate(redirectTarget, { replace: true });
  }, []);
}

export const pageConfig = definePageConfig(() => {
  return {
    title: 'Higress Console',
  };
});
