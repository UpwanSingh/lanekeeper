; Kotlin tags. The Kotlin grammar package ships no tags.scm; written for @tree-sitter-grammars/tree-sitter-kotlin.

(class_declaration
  "interface"
  name: (identifier) @name) @definition.interface

(class_declaration
  (modifiers (class_modifier "enum"))
  name: (identifier) @name) @definition.enum

(class_declaration
  name: (identifier) @name) @definition.class

(object_declaration
  name: (identifier) @name) @definition.class

(function_declaration
  name: (identifier) @name) @definition.function

(type_alias
  type: (identifier) @name) @definition.type

(property_declaration
  (modifiers (property_modifier "const"))
  (variable_declaration (identifier) @name)) @definition.constant

; references

(call_expression
  .
  (identifier) @name) @reference.call

(call_expression
  .
  (navigation_expression
    (identifier) @name .)) @reference.call

(delegation_specifier
  (user_type (identifier) @name .)) @reference.implementation

(delegation_specifier
  (constructor_invocation (user_type (identifier) @name .))) @reference.implementation

(user_type (identifier) @name .) @reference.type

; imports

(import) @import
