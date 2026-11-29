; Java tags. Based on tree-sitter-java queries/tags.scm.

(class_declaration
  name: (identifier) @name) @definition.class

(record_declaration
  name: (identifier) @name) @definition.class

(interface_declaration
  name: (identifier) @name) @definition.interface

(annotation_type_declaration
  name: (identifier) @name) @definition.interface

(enum_declaration
  name: (identifier) @name) @definition.enum

(method_declaration
  name: (identifier) @name) @definition.method

(constructor_declaration
  name: (identifier) @name) @definition.method

; references

(method_invocation
  name: (identifier) @name
  arguments: (argument_list)) @reference.call

(object_creation_expression
  type: [
    (type_identifier) @name
    (generic_type (type_identifier) @name)
    (scoped_type_identifier (type_identifier) @name .)
  ]) @reference.class

(superclass (type_identifier) @name) @reference.implementation

(type_list (type_identifier) @name) @reference.implementation

(type_identifier) @name @reference.type

; imports

(import_declaration) @import
