'use client';

import MuiSelect, { type SelectProps } from '@mui/material/Select';
import MuiTextField from '@mui/material/TextField';
import { useTheme } from '@mui/material/styles';
import { focusMenu } from './select-menu.js';

export const Select: typeof MuiSelect = Object.assign(function PrismSelect<Value>(props: SelectProps<Value>) {
  const menu = focusMenu(useTheme().components, props);
  return menu ? <MuiSelect {...props} MenuProps={menu} /> : <MuiSelect {...props} />;
}, { muiName: MuiSelect.muiName });

export const TextField: typeof MuiTextField = function PrismTextField(props) {
  const defaults = useTheme().components?.MuiTextField?.defaultProps;
  if (!(props.select ?? defaults?.select) || props.slots?.select || defaults?.slots?.select) {
    return <MuiTextField {...props} />;
  }
  return <MuiTextField {...props} slots={{ ...props.slots, select: Select }} />;
};
