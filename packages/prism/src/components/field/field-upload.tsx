'use client';

/**
 * Field.Upload Component Suite
 *
 * React Hook Form integrated file upload components using react-dropzone.
 * Includes Upload, UploadBox, and UploadAvatar variants.
 *
 * @module components/field
 */

import type { CSSProperties, ReactNode } from 'react';
import { useState, useCallback, useMemo, useRef } from 'react';
import { Controller, useFormContext } from 'react-hook-form';
import { useDropzone } from 'react-dropzone';
import type { DropzoneOptions, FileRejection } from 'react-dropzone';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import IconButton from '@mui/material/IconButton';
import FormHelperText from '@mui/material/FormHelperText';
import Avatar from '@mui/material/Avatar';
import { alpha, useTheme } from '@mui/material/styles';
import type { BoxProps } from '@mui/material/Box';
import type { SxProps, Theme } from '@mui/material/styles';
import { useIsomorphicLayoutEffect } from '../../hooks/use-isomorphic-layout-effect.js';

// =============================================================================
// TYPES
// =============================================================================

/** File value can be File object or URL string */
export type FileValue = File | string;

/** Single or multiple file values */
export type UploadValue = FileValue | FileValue[] | null;

/**
 * Base props shared by all upload variants
 */
export interface UploadBaseProps extends Omit<DropzoneOptions, 'onDrop'> {
  /** Field name in the form */
  name: string;
  /** Error state */
  error?: boolean;
  /** Disable upload */
  disabled?: boolean;
  /** Helper text shown below */
  helperText?: ReactNode;
  /** Custom placeholder content */
  placeholder?: ReactNode;
  /** Custom styles */
  sx?: SxProps<Theme>;
}

/**
 * Props for Field.Upload component
 */
export interface FieldUploadProps extends UploadBaseProps {
  /** Enable multiple file selection */
  multiple?: boolean;
  /** Show thumbnail previews */
  thumbnail?: boolean;
  /** Callback when files are removed */
  onRemove?: (file: FileValue) => void;
  /** Callback to remove all files */
  onRemoveAll?: () => void;
  /** Slot props for nested components */
  slotProps?: {
    wrapper?: Partial<BoxProps>;
  };
}

/**
 * Props for Field.UploadBox component
 */
export interface FieldUploadBoxProps extends UploadBaseProps {
  /** Box size in pixels */
  size?: number;
}

/**
 * Props for Field.UploadAvatar component
 */
export interface FieldUploadAvatarProps extends UploadBaseProps {
  /** Avatar size in pixels */
  size?: number;
}

// =============================================================================
// HELPERS
// =============================================================================

/**
 * Format file size for display
 */
function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * A file read may finish after the form changes. Keep an identity for each
 * committed target, including a move away and back to the same field.
 */
function useDropGuard(name: string, value: UploadValue, disabled = false, multiple = false) {
  const { control, getValues } = useFormContext();
  const target = useMemo(
    () => ({ control, name, value: Array.isArray(value) ? [...value] : value, disabled, multiple }),
    [control, name, value, disabled, multiple]
  );
  const active = useRef<typeof target | null>(null);
  useIsomorphicLayoutEffect(() => {
    active.current = target;
    return () => {
      active.current = null;
    };
  }, [target]);

  return useCallback(() => {
    if (active.current !== target || target.disabled) return false;
    // RHF may already hold a new value before React commits the next render.
    const actual: unknown = getValues(target.name);
    const expected = target.value;
    if (!Array.isArray(expected)) return actual === expected;
    return (
      Array.isArray(actual) && actual.length === expected.length && expected.every((file, i) => actual[i] === file)
    );
  }, [getValues, target]);
}

/** RHF owns the selection. A native FileList can only be cleared as a whole. */
function useUploadDropzone(
  name: string,
  value: UploadValue,
  options: DropzoneOptions,
  setRejections?: (files: FileRejection[]) => void
) {
  const { control, subscribe, formState } = useFormContext();
  const zone = useDropzone({
    ...options,
    onDropRejected(rejections, event) {
      // Dropzone discards superseded reads. The surviving event identifies
      // the picker even when getFilesFromEvent returned transformed files.
      const input = zone.inputRef.current;
      const selection = input && event?.target === input ? input.files : null;
      try {
        options.onDropRejected?.(rejections, event);
      } finally {
        if (input && selection && input.files === selection) input.value = '';
      }
    },
  });
  const { inputRef, clearFiles } = zone;
  useIsomorphicLayoutEffect(() => {
    // A form reset may restore the same null while the picker is still reading.
    // Bulk edits can also publish defaults, but keep the same form snapshots.
    let defaults = formState.defaultValues;
    let touched: typeof formState.touchedFields | undefined = formState.touchedFields;
    return subscribe({
      name,
      exact: true,
      formState: { defaultValues: true },
      callback: ({ name: field, defaultValues, touchedFields }) => {
        if (field !== undefined || (defaults === defaultValues && touched === touchedFields)) return;
        defaults = defaultValues;
        touched = touchedFields;
        clearFiles();
        setRejections?.([]);
      },
    });
  }, [subscribe, formState, name, clearFiles, setRejections]);

  useIsomorphicLayoutEffect(() => {
    const selected = inputRef.current?.files;
    if (!selected?.length) return;
    // A multi-file picker contains only the most recent batch. Earlier files
    // and stored URLs may still belong to the form after that batch is removed.
    const retained = new Set(Array.isArray(value) ? value : [value]);
    if (Array.from(selected).some((file) => !retained.has(file))) clearFiles();
  }, [control, name, value, inputRef, clearFiles]);
  return zone;
}

/** Own one URL per visible File identity. String URLs belong to the caller. */
function usePreviewUrls(value: UploadValue) {
  const owned = useRef(new Map<File, string>());
  const [urls, setUrls] = useState<ReadonlyMap<File, string> | null>(null);

  useIsomorphicLayoutEffect(() => {
    const live = owned.current;
    return () => {
      for (const url of live.values()) URL.revokeObjectURL(url);
      live.clear();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    const live = owned.current;
    const images = new Set<File>();
    for (const file of Array.isArray(value) ? value : [value]) {
      if (typeof File !== 'undefined' && file instanceof File && file.type.startsWith('image/')) images.add(file);
    }

    let changed = false;
    for (const [file, url] of live) {
      if (images.has(file)) continue;
      URL.revokeObjectURL(url);
      live.delete(file);
      changed = true;
    }
    for (const file of images) {
      if (live.has(file)) continue;
      live.set(file, URL.createObjectURL(file));
      changed = true;
    }
    // Publish an immutable snapshot before paint, including after StrictMode replays setup.
    if (live.size === 0) setUrls(null);
    else if (changed) setUrls(new Map(live));
  }, [value]);

  return (file: FileValue | null) => {
    if (!file) return null;
    return typeof file === 'string' ? file : (urls?.get(file) ?? null);
  };
}

function usePreviewUrl(value: FileValue | null) {
  const getPreviewUrl = usePreviewUrls(value);
  return getPreviewUrl(value);
}

/**
 * Get file name for display
 */
function getFileName(file: FileValue): string {
  if (typeof file === 'string') {
    return file.split('/').pop() ?? 'file';
  }
  return file.name;
}

// =============================================================================
// UPLOAD PLACEHOLDER
// =============================================================================

interface PlaceholderProps {
  isDragActive: boolean;
  disabled?: boolean;
}

function UploadPlaceholder({ isDragActive, disabled }: PlaceholderProps): ReactNode {
  const theme = useTheme();

  return (
    <Stack
      spacing={1}
      sx={{
        alignItems: "center",
        justifyContent: "center",
        p: 3,
        textAlign: 'center',
        color: disabled ? 'text.disabled' : 'text.secondary'
      }}>
      <Box
        component="span"
        sx={{
          width: 48,
          height: 48,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: '50%',
          bgcolor: alpha(theme.palette.primary.main, 0.08),
          color: 'primary.main',
          fontSize: 24,
        }}
      >
        📁
      </Box>
      <Typography variant="body2" component="span">
        {isDragActive ? (
          'Drop files here'
        ) : (
          <>
            Drag & drop files here, or{' '}
            <Typography component="span" variant="body2" sx={{ color: 'primary.main', textDecoration: 'underline' }}>
              browse
            </Typography>
          </>
        )}
      </Typography>
    </Stack>
  );
}

// =============================================================================
// FILE PREVIEW
// =============================================================================

interface FilePreviewProps {
  files: FileValue[];
  thumbnail?: boolean;
  onRemove?: (file: FileValue) => void;
}

function FilePreview({ files, thumbnail, onRemove }: FilePreviewProps): ReactNode {
  const getPreviewUrl = usePreviewUrls(thumbnail ? files : null);
  if (files.length === 0) return null;

  return (
    <Stack spacing={1} sx={{ mt: 2 }}>
      {files.map((file, index) => {
        const previewUrl = thumbnail ? getPreviewUrl(file) : null;
        const fileName = getFileName(file);
        const fileSize = typeof File !== 'undefined' && file instanceof File ? formatFileSize(file.size) : '';

        return (
          <Box
            key={`${fileName}-${index}`}
            sx={{
              p: 1,
              display: 'flex',
              alignItems: 'center',
              gap: 1.5,
              borderRadius: 1,
              bgcolor: 'background.neutral',
              border: '1px solid',
              borderColor: 'divider',
            }}
          >
            {previewUrl && (
              <Box
                component="img"
                src={previewUrl}
                alt={fileName}
                sx={{
                  width: 40,
                  height: 40,
                  borderRadius: 0.5,
                  objectFit: 'cover',
                  flexShrink: 0,
                }}
              />
            )}
            <Box sx={{ flexGrow: 1, minWidth: 0 }}>
              <Typography variant="body2" noWrap>
                {fileName}
              </Typography>
              {fileSize && (
                <Typography variant="caption" sx={{
                  color: "text.secondary"
                }}>
                  {fileSize}
                </Typography>
              )}
            </Box>
            {onRemove && (
              <IconButton
                size="small"
                onClick={() => onRemove(file)}
                // The glyph IS the accessible name without this: a screen
                // reader announces the button as "multiplication x".
                aria-label={`Remove ${fileName}`}
                sx={{ flexShrink: 0 }}
              >
                ✕
              </IconButton>
            )}
          </Box>
        );
      })}
    </Stack>
  );
}

// =============================================================================
// REJECTION FILES
// =============================================================================

interface RejectionFilesProps {
  rejections: FileRejection[];
}

function RejectionFiles({ rejections }: RejectionFilesProps): ReactNode {
  if (rejections.length === 0) return null;

  return (
    <Box sx={{ mt: 2 }}>
      {rejections.map(({ file, errors }) => (
        <Box
          key={file.name}
          sx={{
            p: 1,
            mb: 1,
            borderRadius: 1,
            bgcolor: 'error.lighter',
            border: '1px solid',
            borderColor: 'error.light',
          }}
        >
          <Typography variant="body2" color="error">
            {file.name}
          </Typography>
          {errors.map((error) => (
            <Typography key={error.code} variant="caption" color="error">
              {error.message}
            </Typography>
          ))}
        </Box>
      ))}
    </Box>
  );
}

// =============================================================================
// FIELD.UPLOAD INNER COMPONENT
// =============================================================================

interface FieldUploadInnerProps {
  value: UploadValue;
  error?: { message?: string };
  multiple: boolean;
  thumbnail: boolean;
  disabled?: boolean;
  helperText?: ReactNode;
  placeholder?: ReactNode;
  onRemove?: (file: FileValue) => void;
  onRemoveAll?: () => void;
  slotProps?: FieldUploadProps['slotProps'];
  sx?: SxProps<Theme>;
  dropzoneOptions: Omit<DropzoneOptions, 'onDrop'>;
  setValue: (name: string, value: UploadValue, options?: { shouldValidate?: boolean }) => void;
  name: string;
}

/**
 * Inner component for FieldUpload to properly use hooks.
 * Extracted to comply with Rules of Hooks.
 */
function FieldUploadInner({
  value,
  error,
  multiple,
  thumbnail,
  disabled,
  helperText,
  placeholder,
  onRemove,
  onRemoveAll,
  slotProps,
  sx,
  dropzoneOptions,
  setValue,
  name,
}: FieldUploadInnerProps): ReactNode {
  const theme = useTheme();
  const [rejections, setRejections] = useState<FileRejection[]>([]);

  const files: FileValue[] = useMemo(() => {
    if (!value) return [];
    return Array.isArray(value) ? value : [value];
  }, [value]);

  const isCurrentDrop = useDropGuard(name, value, disabled, multiple);
  const onDrop = useCallback(
    (acceptedFiles: File[], fileRejections: FileRejection[]) => {
      if (!isCurrentDrop()) return;
      setRejections(fileRejections);

      if (acceptedFiles.length === 0) return;

      if (multiple) {
        setValue(name, [...files, ...acceptedFiles], { shouldValidate: true });
      } else {
        setValue(name, acceptedFiles[0], { shouldValidate: true });
      }
    },
    [files, isCurrentDrop, multiple, name, setValue]
  );

  const handleRemove = useCallback(
    (file: FileValue) => {
      const newFiles = files.filter((f) => f !== file);
      setValue(name, multiple ? newFiles : null, { shouldValidate: true });
      onRemove?.(file);
    },
    [files, multiple, name, onRemove, setValue]
  );

  const handleRemoveAll = useCallback(() => {
    setValue(name, multiple ? [] : null, { shouldValidate: true });
    onRemoveAll?.();
  }, [multiple, name, onRemoveAll, setValue]);

  const { getRootProps, getInputProps, isDragActive } = useUploadDropzone(name, value, {
    ...dropzoneOptions,
    multiple,
    disabled,
    onDrop,
  }, setRejections);

  const hasError = !!error;
  const hasFiles = files.length > 0;

  return (
    <Box {...slotProps?.wrapper}>
      <Box
        {...getRootProps()}
        sx={{
          p: 0,
          outline: 'none',
          borderRadius: 1,
          cursor: disabled ? 'default' : 'pointer',
          overflow: 'hidden',
          border: '1px dashed',
          borderColor: hasError ? 'error.main' : isDragActive ? 'primary.main' : 'divider',
          bgcolor: isDragActive ? alpha(theme.palette.primary.main, 0.08) : 'background.paper',
          transition: theme.transitions.create(['border-color', 'background-color']),
          '&:hover': {
            borderColor: disabled ? 'divider' : 'primary.main',
            bgcolor: disabled ? 'background.paper' : alpha(theme.palette.primary.main, 0.04),
          },
          ...sx,
        }}
      >
        <input {...getInputProps()} />
        {placeholder ?? <UploadPlaceholder isDragActive={isDragActive} disabled={disabled} />}
      </Box>

      <RejectionFiles rejections={rejections} />

      <FilePreview files={files} thumbnail={thumbnail} onRemove={handleRemove} />

      {hasFiles && multiple && onRemoveAll && (
        <Box sx={{ mt: 1, textAlign: 'right' }}>
          <Typography
            component="button"
            type="button"
            variant="caption"
            onClick={handleRemoveAll}
            sx={{
              color: 'error.main',
              cursor: 'pointer',
              border: 'none',
              bgcolor: 'transparent',
              '&:hover': { textDecoration: 'underline' },
            }}
          >
            Remove all
          </Typography>
        </Box>
      )}

      {(error?.message || helperText) && (
        <FormHelperText error={hasError} sx={{ mt: 1 }}>
          {error?.message ?? helperText}
        </FormHelperText>
      )}
    </Box>
  );
}

// =============================================================================
// FIELD.UPLOAD
// =============================================================================

/**
 * Field.Upload - File upload with drag & drop and React Hook Form integration.
 *
 * @example
 * ```tsx
 * <FormProvider {...methods}>
 *   <Field.Upload
 *     name="documents"
 *     multiple
 *     accept={{ 'application/pdf': ['.pdf'] }}
 *     maxSize={5 * 1024 * 1024}
 *   />
 * </FormProvider>
 * ```
 *
 * @example
 * ```tsx
 * // With thumbnail previews
 * <Field.Upload
 *   name="images"
 *   multiple
 *   thumbnail
 *   accept={{ 'image/*': [] }}
 *   onRemove={(file) => console.log('Removed:', file)}
 * />
 * ```
 */
export function FieldUpload({
  name,
  multiple = false,
  thumbnail = false,
  disabled,
  helperText,
  placeholder,
  onRemove,
  onRemoveAll,
  slotProps,
  sx,
  ...dropzoneOptions
}: FieldUploadProps): ReactNode {
  const { control, setValue } = useFormContext();

  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState: { error } }) => (
        <FieldUploadInner
          value={field.value}
          error={error}
          multiple={multiple}
          thumbnail={thumbnail}
          disabled={disabled}
          helperText={helperText}
          placeholder={placeholder}
          onRemove={onRemove}
          onRemoveAll={onRemoveAll}
          slotProps={slotProps}
          sx={sx}
          dropzoneOptions={dropzoneOptions}
          setValue={setValue}
          name={name}
        />
      )}
    />
  );
}

// =============================================================================
// FIELD.UPLOAD BOX INNER
// =============================================================================

interface FieldUploadBoxInnerProps {
  value: FileValue | null;
  error?: { message?: string };
  size: number;
  disabled?: boolean;
  helperText?: ReactNode;
  sx?: SxProps<Theme>;
  dropzoneOptions: Omit<DropzoneOptions, 'onDrop'>;
  setValue: (name: string, value: UploadValue, options?: { shouldValidate?: boolean }) => void;
  name: string;
}

function FieldUploadBoxInner({
  value,
  error,
  size,
  disabled,
  helperText,
  sx,
  dropzoneOptions,
  setValue,
  name,
}: FieldUploadBoxInnerProps): ReactNode {
  const theme = useTheme();

  const isCurrentDrop = useDropGuard(name, value, disabled);
  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      if (acceptedFiles.length > 0 && isCurrentDrop()) {
        setValue(name, acceptedFiles[0], { shouldValidate: true });
      }
    },
    [isCurrentDrop, name, setValue]
  );

  const { getRootProps, getInputProps, isDragActive } = useUploadDropzone(name, value, {
    ...dropzoneOptions,
    multiple: false,
    disabled,
    onDrop,
  });

  const previewUrl = usePreviewUrl(value);
  const hasError = !!error;

  return (
    <Box>
      <Box
        {...getRootProps()}
        sx={{
          width: size,
          height: size,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 1,
          cursor: disabled ? 'default' : 'pointer',
          border: '1px dashed',
          borderColor: hasError ? 'error.main' : isDragActive ? 'primary.main' : 'divider',
          bgcolor: isDragActive ? alpha(theme.palette.primary.main, 0.08) : 'background.paper',
          backgroundImage: previewUrl ? 'var(--prism-upload-preview)' : 'none',
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          transition: theme.transitions.create(['border-color', 'background-color']),
          '&:hover': {
            borderColor: disabled ? 'divider' : 'primary.main',
          },
          ...sx,
        }}
        // Keep ephemeral blob URLs out of Emotion's permanent stylesheet cache.
        style={previewUrl ? ({ '--prism-upload-preview': `url(${previewUrl})` } as CSSProperties) : undefined}
      >
        <input {...getInputProps()} />
        {!previewUrl && (
          <Typography
            sx={{
              fontSize: size / 3,
              color: isDragActive ? 'primary.main' : 'text.disabled',
            }}
          >
            +
          </Typography>
        )}
      </Box>

      {(error?.message || helperText) && (
        <FormHelperText error={hasError} sx={{ mt: 0.5 }}>
          {error?.message ?? helperText}
        </FormHelperText>
      )}
    </Box>
  );
}

// =============================================================================
// FIELD.UPLOAD BOX
// =============================================================================

/**
 * Field.UploadBox - Compact square upload box for minimal UI.
 *
 * @example
 * ```tsx
 * <Field.UploadBox
 *   name="thumbnail"
 *   size={80}
 *   accept={{ 'image/*': [] }}
 * />
 * ```
 */
export function FieldUploadBox({
  name,
  size = 64,
  disabled,
  helperText,
  sx,
  ...dropzoneOptions
}: FieldUploadBoxProps): ReactNode {
  const { control, setValue } = useFormContext();

  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState: { error } }) => (
        <FieldUploadBoxInner
          value={field.value}
          error={error}
          size={size}
          disabled={disabled}
          helperText={helperText}
          sx={sx}
          dropzoneOptions={dropzoneOptions}
          setValue={setValue}
          name={name}
        />
      )}
    />
  );
}

// =============================================================================
// FIELD.UPLOAD AVATAR INNER
// =============================================================================

interface FieldUploadAvatarInnerProps {
  value: FileValue | null;
  error?: { message?: string };
  size: number;
  disabled?: boolean;
  helperText?: ReactNode;
  sx?: SxProps<Theme>;
  dropzoneOptions: Omit<DropzoneOptions, 'onDrop'>;
  setValue: (name: string, value: UploadValue, options?: { shouldValidate?: boolean }) => void;
  name: string;
}

function FieldUploadAvatarInner({
  value,
  error,
  size,
  disabled,
  helperText,
  sx,
  dropzoneOptions,
  setValue,
  name,
}: FieldUploadAvatarInnerProps): ReactNode {
  const theme = useTheme();

  const isCurrentDrop = useDropGuard(name, value, disabled);
  const onDrop = useCallback(
    (acceptedFiles: File[]) => {
      if (acceptedFiles.length > 0 && isCurrentDrop()) {
        setValue(name, acceptedFiles[0], { shouldValidate: true });
      }
    },
    [isCurrentDrop, name, setValue]
  );

  const { getRootProps, getInputProps, isDragActive } = useUploadDropzone(name, value, {
    ...dropzoneOptions,
    multiple: false,
    disabled,
    accept: dropzoneOptions.accept ?? { 'image/*': [] },
    onDrop,
  });

  const previewUrl = usePreviewUrl(value);
  const hasError = !!error;

  return (
    <Box sx={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'center' }}>
      <Box
        {...getRootProps()}
        sx={{
          width: size,
          height: size,
          borderRadius: '50%',
          cursor: disabled ? 'default' : 'pointer',
          position: 'relative',
          overflow: 'hidden',
          border: '1px dashed',
          borderColor: hasError ? 'error.main' : isDragActive ? 'primary.main' : 'divider',
          transition: theme.transitions.create(['border-color']),
          '&:hover .upload-overlay': {
            opacity: disabled ? 0 : 1,
          },
          ...sx,
        }}
      >
        <input {...getInputProps()} />

        <Avatar
          src={previewUrl ?? undefined}
          sx={{
            width: '100%',
            height: '100%',
            bgcolor: 'background.neutral',
          }}
        >
          {!previewUrl && <Typography sx={{ fontSize: size / 4, color: 'text.disabled' }}>📷</Typography>}
        </Avatar>

        {/* Hover overlay */}
        <Box
          className="upload-overlay"
          sx={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            bgcolor: alpha(theme.palette.grey[900], 0.64),
            color: 'common.white',
            opacity: isDragActive ? 1 : 0,
            transition: theme.transitions.create('opacity'),
          }}
        >
          <Typography sx={{ fontSize: size / 6 }}>📷</Typography>
          <Typography variant="caption">{previewUrl ? 'Update' : 'Upload'}</Typography>
        </Box>
      </Box>

      {(error?.message || helperText) && (
        <FormHelperText error={hasError} sx={{ mt: 1, textAlign: 'center' }}>
          {error?.message ?? helperText}
        </FormHelperText>
      )}
    </Box>
  );
}

// =============================================================================
// FIELD.UPLOAD AVATAR
// =============================================================================

/**
 * Field.UploadAvatar - Circular avatar upload with preview.
 *
 * @example
 * ```tsx
 * <Field.UploadAvatar
 *   name="avatar"
 *   size={120}
 *   accept={{ 'image/*': [] }}
 *   maxSize={3 * 1024 * 1024}
 * />
 * ```
 */
export function FieldUploadAvatar({
  name,
  size = 144,
  disabled,
  helperText,
  sx,
  ...dropzoneOptions
}: FieldUploadAvatarProps): ReactNode {
  const { control, setValue } = useFormContext();

  return (
    <Controller
      name={name}
      control={control}
      render={({ field, fieldState: { error } }) => (
        <FieldUploadAvatarInner
          value={field.value}
          error={error}
          size={size}
          disabled={disabled}
          helperText={helperText}
          sx={sx}
          dropzoneOptions={dropzoneOptions}
          setValue={setValue}
          name={name}
        />
      )}
    />
  );
}
