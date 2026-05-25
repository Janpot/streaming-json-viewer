'use client';

import { useState } from 'react';
import { Checkbox } from '@base-ui/react/checkbox';
import { JsonViewer } from 'streaming-json-viewer';
import { Checkmark, Chevron } from './icons';
import data from './data.json';
import styles from './index.module.css';

export default function Demo() {
  const [sticky, setSticky] = useState(true);
  return (
    <JsonViewer.Root value={data} sticky={sticky}>
      <label className={styles.toggle}>
        <Checkbox.Root
          className={styles.checkbox}
          checked={sticky}
          onCheckedChange={setSticky}
        >
          <Checkbox.Indicator className={styles.checkboxIndicator}>
            <Checkmark />
          </Checkbox.Indicator>
        </Checkbox.Root>
        sticky headers
      </label>
      <JsonViewer.Viewport className={styles.viewport}>
        <JsonViewer.Content>
          {() => (
            <JsonViewer.Property className={styles.property}>
              <JsonViewer.Line className={styles.line}>
                <JsonViewer.Trigger className={styles.trigger}>
                  <Chevron />
                </JsonViewer.Trigger>
                <JsonViewer.LineContent />
              </JsonViewer.Line>
              <JsonViewer.Children className={styles.group} />
            </JsonViewer.Property>
          )}
        </JsonViewer.Content>
      </JsonViewer.Viewport>
    </JsonViewer.Root>
  );
}
