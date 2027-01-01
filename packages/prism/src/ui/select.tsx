'use client';

import { useState } from 'react';
import type { MenuOwnerState } from '@mui/material/Menu';
import MenuList, { type MenuListProps } from '@mui/material/MenuList';
import MuiSelect, { type SelectProps } from '@mui/material/Select';
import type { TablePaginationProps } from '@mui/material/TablePagination';
import MuiTextField from '@mui/material/TextField';
import { styled, useTheme, type Theme } from '@mui/material/styles';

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

function focusMenu(components: Theme['components'], props?: Pick<SelectProps, 'native' | 'MenuProps'>) {
  const menu = props?.MenuProps ?? components?.MuiSelect?.defaultProps?.MenuProps;
  if (props?.native || menu?.slots?.list || components?.MuiMenu?.defaultProps?.slots?.list) return undefined;
  return { ...menu, slots: { ...menu?.slots, list: SelectList } };
}

// TablePagination owns a styled Select. Change only its menu list so the
// pagination styles, labels, actions and custom theme slots survive.
export function usePageSizeOptions(
  size: number, choices: number[], resizable: boolean,
): Pick<TablePaginationProps, 'rowsPerPageOptions' | 'slotProps'> {
  const components = useTheme().components;
  const defaults = components?.MuiTablePagination?.defaultProps;
  const select = defaults?.slotProps?.select;
  const rowsPerPageOptions = resizable ? [...new Set([...choices, size])] : [size];
  if (rowsPerPageOptions.length < 2 || defaults?.slots?.select || typeof select === 'function') return { rowsPerPageOptions };
  const menu = focusMenu(components, select);
  if (!menu) return { rowsPerPageOptions };
  return { rowsPerPageOptions, slotProps: { ...defaults?.slotProps, select: { ...select, MenuProps: menu } } };
}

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
