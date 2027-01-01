'use client';

import { useState } from 'react';
import type { MenuOwnerState } from '@mui/material/Menu';
import MenuList, { type MenuListProps } from '@mui/material/MenuList';
import MuiSelect, { type SelectProps } from '@mui/material/Select';
import MuiTextField from '@mui/material/TextField';
import { styled, useTheme } from '@mui/material/styles';

// Retain MuiMenu list styling, including the application's theme overrides.
const List = styled(MenuList, { name: 'MuiMenu', slot: 'List' })<{ ownerState: MenuOwnerState }>({
  outline: 0,
});

function SelectList(props: MenuListProps & { ownerState: MenuOwnerState }) {
  const { open } = props.ownerState;
  const [session, setSession] = useState({ open, key: 0 });
  // A list can outlive Escape during the exit transition or with keepMounted.
  // Reset only its roving focus on the next actual open. MUI picks the first
  // eligible selected item and keeps the original field, refs and popup ID.
  if (open !== session.open) setSession({ open, key: session.key + Number(open) });
  return <List key={session.key} {...props} />;
}

export const Select: typeof MuiSelect = Object.assign(function PrismSelect<Value>(props: SelectProps<Value>) {
  const components = useTheme().components;
  const menu = props.MenuProps ?? components?.MuiSelect?.defaultProps?.MenuProps;
  if (props.native || menu?.slots?.list || components?.MuiMenu?.defaultProps?.slots?.list) {
    return <MuiSelect {...props} />;
  }
  return <MuiSelect {...props} MenuProps={{ ...menu, slots: { ...menu?.slots, list: SelectList } }} />;
}, { muiName: MuiSelect.muiName });

export const TextField: typeof MuiTextField = function PrismTextField(props) {
  const defaults = useTheme().components?.MuiTextField?.defaultProps;
  if (!(props.select ?? defaults?.select) || props.slots?.select || defaults?.slots?.select) {
    return <MuiTextField {...props} />;
  }
  return <MuiTextField {...props} slots={{ ...props.slots, select: Select }} />;
};
