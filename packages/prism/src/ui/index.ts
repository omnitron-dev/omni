/**
 * Theme-native composition primitives. These are the original MUI components,
 * with their complete types, keyboard behavior and slot APIs, under Prism's
 * supported package surface. No duplicate state, styling engine or wrappers.
 * Use createPrismTheme / PrismThemeProvider when composing a small application;
 * use PrismProvider for the full settings/localization stack.
 */
export {
  Alert,
  AlertTitle,
  Accordion,
  AccordionSummary,
  AccordionDetails,
  AppBar,
  Autocomplete,
  Avatar,
  Badge,
  Box,
  Button,
  ButtonBase,
  ButtonGroup,
  Card,
  CardActionArea,
  CardActions,
  CardContent,
  CardHeader,
  Checkbox,
  Chip,
  CircularProgress,
  Collapse,
  Container,
  Divider,
  Drawer,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogContentText,
  DialogActions,
  Fab,
  Fade,
  FormControl,
  FormControlLabel,
  FormLabel,
  FormHelperText,
  Grid,
  IconButton,
  InputAdornment,
  InputBase,
  InputLabel,
  LinearProgress,
  Link,
  List,
  ListItem,
  ListItemAvatar,
  ListItemIcon,
  ListItemButton,
  ListItemText,
  ListSubheader,
  Menu,
  MenuItem,
  MenuList,
  Modal,
  Pagination,
  Paper,
  Popover,
  Radio,
  RadioGroup,
  Rating,
  Select,
  Skeleton,
  Slider,
  Snackbar,
  Stack,
  Step,
  StepLabel,
  Stepper,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TablePagination,
  TableRow,
  TableSortLabel,
  Tab,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Toolbar,
  Tooltip,
  Typography,
} from '@mui/material';
export { default as Tabs } from '@mui/material/Tabs';
export { multilineChipSx } from '../theme/components/Chip.js';
export type {
  AutocompleteProps,
  ButtonProps,
  CheckboxProps,
  ChipProps,
  GridProps,
  PaginationProps,
  SliderProps,
  StackProps,
  SxProps,
  TablePaginationProps,
  TextFieldProps,
  Theme,
} from '@mui/material';
export { ThemeProvider as PrismThemeProvider, useTheme } from '@mui/material/styles';
export { default as useMediaQuery } from '@mui/material/useMediaQuery';

export { default as Breadcrumbs } from '@mui/material/Breadcrumbs';

export { default as SvgIcon } from '@mui/material/SvgIcon';
export type { SvgIconProps } from '@mui/material/SvgIcon';
export {
  PrismIconProvider,
  prismIconNames,
  selectPrismIcons,
  type PrismIconSet,
  type PrismIconName,
  type PrismIconComponent,
} from '../icons/context.js';

// Lightweight layout primitive; importing it must not load editor/map barrels.
export { Scrollbar, type ScrollbarProps } from '../components/scrollbar/index.js';

export {
  PrismDatePicker,
  PrismTimePicker,
  PrismDateTimePicker,
  datePickerRuRU,
  datePickerEnUS,
  type PrismCalendarInputProps,
} from '../components/date-input/index.js';
