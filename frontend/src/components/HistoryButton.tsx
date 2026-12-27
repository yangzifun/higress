import React from 'react';

// Shared "open in new tab" link button (extracted from the removed AI module so non-AI pages keep working).
const HistoryButton = (props: { text?: string; path?: string }) => {
  const { text = '', path = '' } = props;
  return (
    <a href={path} target="_blank" rel="noreferrer">{text}</a>
  );
};

export default HistoryButton;
export { HistoryButton };
